-- Keep only a bounded, non-content diagnostic for supported parser errors.
ALTER TABLE public.bsb_intake_failures
  ADD COLUMN error_detail text CHECK (error_detail IS NULL OR char_length(error_detail) <= 160);
