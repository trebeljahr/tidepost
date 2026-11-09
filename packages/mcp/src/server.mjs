// The MCP tools. They create drafts, add photos and attach caption suggestions. None of them
// writes a caption, approves or publishes: those stay with the person, in tidepost.
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_ITEMS, chooseAspect, hamming, preparePhoto } from "./images.mjs";
import { planFolder } from "./ingest.mjs";

export const VERSION = "0.1.0";
const DUPLICATE_DISTANCE = 6;
const Aspect = z.enum(["auto", "4:5", "1:1", "1.91:1"]);


const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failure = (e) => ({ isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] });

/** A post as an agent needs it: no photo bytes, the caption as the person wrote it (read only). */
function summary(post, origin) {
  return {
    id: post.id,
    status: post.status,
    link: `${origin}/#/post/${post.id}`,
    caption: post.caption,
    suggestion: post.suggestion,
    aspect: post.aspect,
    scheduledAt: post.scheduledAt ? new Date(post.scheduledAt * 1000).toISOString() : null,
    photos: post.items.map((it) => ({ id: it.id, altText: it.altText, width: it.width, height: it.height })),
    problems: post.problems,
  };
}

/**
 * @param {import("./client.mjs").TidepostClient} client
 */
export function createServer(client) {
  const server = new McpServer({ name: "tidepost", version: VERSION });

  /** Run a tool that needs a token; when there is none yet, start pairing and say what to do. */
  const connected = (fn) => async (args) => {
    try {
      if (!(await client.loadToken())) {
        const p = await client.startPairing();
        return failure(new Error(pairingMessage(p)));
      }
      return await fn(args);
    } catch (e) {
      return failure(e);
    }
  };

  const pairingMessage = (p) =>
    `Not connected to tidepost yet. Ask the person to open ${p.verifyUrl}, check that the code there is ${p.userCode}, and click Allow. Then call connect again. The code expires in ${Math.max(1, Math.round((p.expiresAt - Date.now()) / 60000))} minutes.`;

  let hashes = null;
  const loadHashes = async () => {
    hashes ??= await client.raw("/api/hashes").catch(() => ({ own: [], grid: [] }));
    return hashes;
  };
  const duplicateOf = async (dhash) => {
    const h = await loadHashes();
    const own = h.own.find((x) => hamming(x.dhash, dhash) <= DUPLICATE_DISTANCE);
    if (own) return own.status === "published" ? `a photo already published with tidepost (post ${own.postId})` : `a photo in post ${own.postId}`;
    if (h.grid.some((x) => hamming(x.dhash, dhash) <= DUPLICATE_DISTANCE)) return "a photo already on the Instagram profile";
    return null;
  };

  /** Crop, resize and hash each photo; set aside the ones that fail or look like duplicates. */
  const prepare = async (paths, aspect, altTexts = [], skipDuplicates = true) => {
    const ready = [];
    const results = [];
    for (const [i, path] of paths.entries()) {
      const file = resolve(path);
      try {
        const photo = await preparePhoto(file, aspect);
        const dup = await duplicateOf(photo.dhash);
        if (dup && skipDuplicates) results.push({ file, skipped: `looks like ${dup}` });
        else ready.push({ file, photo, alt: altTexts[i] ?? "", warning: dup ? `looks like ${dup}` : undefined });
      } catch (e) {
        results.push({ file, error: e.message });
      }
    }
    return { ready, results };
  };

  /** Upload prepared photos into a draft, in order. */
  const upload = async (post, ready, results) => {
    let latest = post;
    for (const { file, photo, alt, warning } of ready) {
      try {
        const added = await client.addPhoto(latest.id, photo, alt);
        latest = added;
        let kept = true;
        if (added.addedItemId) {
          try {
            latest = await client.putOriginal(added.addedItemId, photo.original);
          } catch {
            kept = false; // the photo works without it; only moving the crop later needs it
          }
        }
        hashes?.own.push({ postId: latest.id, itemId: added.addedItemId, dhash: photo.dhash, status: latest.status });
        results.push({ file, itemId: added.addedItemId, size: `${photo.width}×${photo.height}`, ...(warning ? { warning } : {}), ...(kept ? {} : { note: "original not kept" }) });
      } catch (e) {
        results.push({ file, error: e.message });
      }
    }
    return latest;
  };

  /** A new draft from photos. No draft at all when none of the photos is new. */
  const draftFrom = async (paths, aspect, altTexts, skipDuplicates, suggestion) => {
    const shape = aspect && aspect !== "auto" ? aspect : await chooseAspect(paths.map((p) => resolve(p)));
    const { ready, results } = await prepare(paths, shape, altTexts, skipDuplicates);
    if (!ready.length) return { post: null, results };
    let post = await upload(await client.createDraft(shape), ready, results);
    if (suggestion) post = await client.setSuggestion(post.id, suggestion);
    return { post, results };
  };

  server.registerTool(
    "connect",
    {
      title: "Connect to tidepost",
      description: "Pair this server with the tidepost instance (once). Returns a link and a code for the person to allow, or confirms the connection.",
      inputSchema: {},
    },
    async () => {
      try {
        if (await client.loadToken()) {
          await client.listPosts();
          return text(`Connected to ${client.origin}.`);
        }
        const p = await client.startPairing();
        // Give a quick Allow a moment to land, so one call can finish the job.
        const done = await Promise.race([p.promise.then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 20_000))]);
        if (done && (await client.loadToken())) return text(`Connected to ${client.origin}. The token is saved in ${client.configPath}.`);
        return text(pairingMessage(p));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "list_posts",
    {
      title: "List posts",
      description: "List tidepost posts (newest first) with status, caption, suggestion and photo count.",
      inputSchema: {
        status: z.enum(["draft", "approved", "publishing", "published", "failed", "needs_approval"]).optional().describe("Only posts with this status."),
        limit: z.number().int().min(1).max(500).optional().describe("At most this many (default 50)."),
      },
    },
    connected(async ({ status, limit = 50 }) => {
      const { posts } = await client.listPosts();
      const list = posts.filter((p) => !status || p.status === status).slice(0, limit);
      return text(list.map((p) => ({ ...summary(p, client.origin), photos: p.items.length })));
    }),
  );

  server.registerTool(
    "get_post",
    {
      title: "Get a post",
      description: "One post with its photos' alt texts.",
      inputSchema: { post_id: z.string() },
    },
    connected(async ({ post_id }) => text(summary(await client.getPost(post_id), client.origin))),
  );

  server.registerTool(
    "create_draft",
    {
      title: "Create a draft from photos",
      description:
        "Create one draft post from local photo files, in the given order. Each photo is center-cropped to the post's shape, resized to at most 1080 px wide and uploaded as JPEG. Photos that look like ones already in tidepost or on the profile are skipped unless skip_duplicates is false. The caption stays empty: pass `suggestion` to offer one, which the person may take or ignore.",
      inputSchema: {
        images: z.array(z.string()).min(1).max(MAX_ITEMS).describe("Absolute paths of the photos, in carousel order."),
        aspect: Aspect.optional().describe('Shape of every photo in the post. "auto" (default): 1.91:1 when most photos are landscape, else 4:5.'),
        alt_texts: z.array(z.string()).optional().describe("Alt text per photo, same order as images."),
        suggestion: z.string().max(5000).optional().describe("A caption suggestion shown next to the caption field. Never written into the caption."),
        skip_duplicates: z.boolean().optional(),
      },
    },
    connected(async ({ images, aspect, alt_texts, suggestion, skip_duplicates = true }) => {
      const { post, results } = await draftFrom(images, aspect, alt_texts, skip_duplicates, suggestion);
      if (!post) return text({ post: null, note: "No draft was created: none of the photos could be added.", photos: results });
      return text({ post: summary(post, client.origin), photos: results });
    }),
  );

  server.registerTool(
    "add_photos",
    {
      title: "Add photos to a draft",
      description: "Append local photo files to an existing draft, cropped to the draft's shape.",
      inputSchema: {
        post_id: z.string(),
        images: z.array(z.string()).min(1).max(MAX_ITEMS),
        alt_texts: z.array(z.string()).optional(),
        skip_duplicates: z.boolean().optional(),
      },
    },
    connected(async ({ post_id, images, alt_texts, skip_duplicates = true }) => {
      const post = await client.getPost(post_id);
      if (post.status !== "draft") throw new Error(`Post ${post_id} is ${post.status}; photos can only be added to drafts.`);
      if (post.items.length + images.length > MAX_ITEMS) throw new Error(`Post ${post_id} has ${post.items.length} photos; adding ${images.length} would pass ${MAX_ITEMS}.`);
      const { ready, results } = await prepare(images, post.aspect, alt_texts, skip_duplicates);
      const latest = ready.length ? await upload(post, ready, results) : post;
      return text({ post: summary(latest, client.origin), photos: results });
    }),
  );

  server.registerTool(
    "suggest_caption",
    {
      title: "Suggest a caption",
      description: "Attach a caption suggestion to a post. It shows next to the caption field in tidepost; the caption itself is never changed. Pass an empty string to remove the suggestion.",
      inputSchema: { post_id: z.string(), suggestion: z.string().max(5000) },
    },
    connected(async ({ post_id, suggestion }) => text(summary(await client.setSuggestion(post_id, suggestion || null), client.origin))),
  );

  server.registerTool(
    "ingest_folder",
    {
      title: "Turn a folder of photos into drafts",
      description:
        'Create drafts from a folder. group_by "subfolder" (default): each subfolder is one post and loose photos are one post each; "folder": all photos directly in the folder form one post; "each": one post per photo. Or pass `groups` to say exactly which photos go together (paths relative to the folder or absolute). Posts with more than 20 photos are split. Run with dry_run first to show the person the plan.',
      inputSchema: {
        folder: z.string().describe("Absolute path of the folder."),
        group_by: z.enum(["subfolder", "folder", "each"]).optional(),
        groups: z
          .array(z.object({ images: z.array(z.string()).min(1), name: z.string().optional(), suggestion: z.string().max(5000).optional(), alt_texts: z.array(z.string()).optional() }))
          .optional()
          .describe("Explicit grouping; wins over group_by."),
        aspect: Aspect.optional(),
        dry_run: z.boolean().optional().describe("Only return the plan; upload nothing."),
        skip_duplicates: z.boolean().optional(),
      },
    },
    connected(async ({ folder, group_by, groups, aspect, dry_run = false, skip_duplicates = true }) => {
      const plan = await planFolder(folder, { groupBy: group_by, groups: groups?.map((g) => ({ ...g, altTexts: g.alt_texts })) });
      if (!plan.length) return text(`No photos found in ${folder}.`);
      if (dry_run) return text({ posts: plan.map((g) => ({ name: g.name, photos: g.images, ...(g.suggestion ? { suggestion: g.suggestion } : {}) })) });
      const created = [];
      for (const g of plan) {
        try {
          const { post, results } = await draftFrom(g.images, aspect, g.altTexts, skip_duplicates, g.suggestion);
          created.push({ name: g.name, post: post ? { id: post.id, link: `${client.origin}/#/post/${post.id}`, aspect: post.aspect, photos: post.items.length } : null, photos: results });
        } catch (e) {
          created.push({ name: g.name, error: e.message });
        }
      }
      return text({ created, note: "All posts are drafts with empty captions. The person writes the caption and approves in tidepost." });
    }),
  );

  return server;
}
