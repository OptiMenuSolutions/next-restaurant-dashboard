begin;

alter table public.ingredient_unit_conversions
  drop constraint ingredient_unit_conversions_basis_check,
  add constraint ingredient_unit_conversions_basis_check
    check (basis in ('package_label', 'measured', 'estimated', 'reviewed_estimate'));

commit;