-- Keep each photo's original next to the cropped JPEG, so a photo can be cropped again
-- (another position, or another shape) without picking the file again. crop_offset is the
-- crop box's position along the original's long side (0..1), as the editor sets it.
ALTER TABLE items ADD COLUMN original_key TEXT;
ALTER TABLE items ADD COLUMN original_type TEXT;
ALTER TABLE items ADD COLUMN original_bytes INTEGER;
ALTER TABLE items ADD COLUMN crop_offset REAL;
