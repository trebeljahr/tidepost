import type { Metadata } from "next";

export const metadata: Metadata = { title: "Privacy" };

/** Generic for every tidepost instance: one person runs it for their own Instagram account. */
export default function Privacy() {
  return (
    <main className="mx-auto max-w-2xl px-4 py-10 text-sm leading-relaxed text-zinc-300">
      <h1 className="mb-4 text-2xl font-semibold text-zinc-100">Privacy</h1>
      <p className="mb-3">
        This site runs tidepost, a scheduler that one person deploys on their own Cloudflare account to publish posts to their own Instagram account. There are no other users, no sign-up and no analytics.
      </p>
      <h2 className="mb-2 mt-6 font-medium text-zinc-100">What is stored</h2>
      <ul className="mb-3 list-disc space-y-1 pl-5">
        <li>The owner&apos;s Instagram access token, Instagram user ID and username, to publish posts and renew the token.</li>
        <li>Posts the owner prepares: photos, captions, alt text and schedule. Photos are deleted after they are published.</li>
        <li>A copy of the account&apos;s latest post images (no captions, likes or follower data) for the grid preview.</li>
        <li>Passkey public keys for signing in.</li>
      </ul>
      <p className="mb-3">Everything stays in the owner&apos;s Cloudflare account (D1 and Workers KV). Nothing is sold, shared or sent anywhere except to Instagram&apos;s API when publishing.</p>
      <h2 id="deletion" className="mb-2 mt-6 font-medium text-zinc-100">Deleting your data</h2>
      <p className="mb-3">
        Removing this app in Instagram (Settings → Apps and websites) deletes the stored token, account ID, username and grid copy right away. The owner can also use Settings → Disconnect at any time. Scheduled posts that have not been published stay until the owner deletes them.
      </p>
      <p className="text-zinc-500">tidepost is free software (AGPL-3.0).</p>
    </main>
  );
}
