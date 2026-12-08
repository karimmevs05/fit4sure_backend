-- Build-your-own counter plates: a "protein" or "side" role on an
-- otherwise-ordinary flat-priced counter_products row. Null for everything
-- unrelated to this system (whole dishes, add-ons, drinks, etc). The POS
-- groups every active row with a role into a protein list and a side list
-- for the Full Plate / Custom Plate / Individual Item ordering flow --
-- pricing is just the sum of whichever real flat-priced rows got picked,
-- not a separate bundle price.
ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS plate_role VARCHAR(10)
  CHECK (plate_role IN ('protein', 'side'));
