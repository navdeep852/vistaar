-- =============================================================================
-- Migration: 078_workspace_barcode_uniqueness_and_lookup.sql
-- Description: Enforces workspace-scoped barcode uniqueness for active non-empty
--              barcodes while allowing products without barcodes (NULL/empty) and
--              optimizes barcode lookup for POS / inventory scanning.
-- =============================================================================

-- 1. Normalize stray whitespace-only barcodes to NULL so products without barcodes
--    never collide on uniqueness checks.
UPDATE public.products
SET barcode = NULL
WHERE barcode IS NOT NULL
  AND btrim(barcode) = '';

-- 2. Trim leading/trailing whitespace on existing non-empty barcodes where doing so
--    does not violate uniqueness within the same workspace.
WITH candidates AS (
  SELECT
    id,
    workspace_id,
    btrim(barcode) AS trimmed_barcode,
    ROW_NUMBER() OVER (
      PARTITION BY workspace_id, lower(btrim(barcode))
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM public.products
  WHERE barcode IS NOT NULL
    AND btrim(barcode) <> ''
    AND deleted_at IS NULL
    AND active = TRUE
)
UPDATE public.products p
SET barcode = c.trimmed_barcode
FROM candidates c
WHERE p.id = c.id
  AND c.rn = 1
  AND p.barcode IS DISTINCT FROM c.trimmed_barcode;

-- 3. Partial unique index scoped strictly by workspace_id (not global),
--    case-insensitive & trimmed, allowing unlimited NULL barcodes and deleted history.
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_workspace_barcode_unique
ON public.products (workspace_id, lower(btrim(barcode)))
WHERE barcode IS NOT NULL
  AND btrim(barcode) <> ''
  AND deleted_at IS NULL
  AND active = TRUE;

-- 4. Workspace-scoped lookup index for rapid exact & prefix barcode queries.
CREATE INDEX IF NOT EXISTS idx_products_workspace_barcode_lookup
ON public.products (workspace_id, barcode)
WHERE barcode IS NOT NULL
  AND btrim(barcode) <> '';
