begin;

alter table public.ingredient_unit_conversions
  drop constraint ingredient_unit_conversions_from_unit_check,
  drop constraint ingredient_unit_conversions_to_unit_check,
  add constraint ingredient_unit_conversions_from_unit_check
    check (from_unit in ('each','slice','bunch','package','can','oz','lb','g','kg',
      'fl oz','cup','pt','qt','gal','ml','l','tsp','tbsp')),
  add constraint ingredient_unit_conversions_to_unit_check
    check (to_unit in ('each','can','oz','lb','g','kg',
      'fl oz','cup','pt','qt','gal','ml','l','tsp','tbsp'));

commit;