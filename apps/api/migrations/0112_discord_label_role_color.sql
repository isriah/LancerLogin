-- The color of the Discord role a label is linked to, as Discord's 24-bit RGB integer (0 is Discord's "no color").
-- Core copies it whenever it reads the server's roles (Settings > Labels, the role picker, linking, and previewing or
-- applying role syncs), and the dashboard and modules show it on the label's chips.
-- Additive: the previously deployed Worker never reads it. Not in backups: it is a copy of Discord's value, so a
-- restored link has no color until Core next reads the server's roles.
ALTER TABLE discord_label_role_mappings ADD COLUMN role_color INTEGER CHECK (role_color IS NULL OR (role_color >= 0 AND role_color <= 16777215));
