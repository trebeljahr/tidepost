-- The crop box can be smaller than the largest box of the post's shape. crop_zoom is its size
-- (1 = largest, 2 = half as wide), crop_cross its position along the other side (0..1).
-- NULL on older photos: zoom 1, centred.
ALTER TABLE items ADD COLUMN crop_zoom REAL;
ALTER TABLE items ADD COLUMN crop_cross REAL;
