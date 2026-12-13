alter table public.stock_movements
  add column if not exists payment_history jsonb not null default '[]'::jsonb;

create or replace function public.set_stock_movement_payment_history(
  p_organization_id uuid,
  p_id uuid,
  p_payment_history jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payment jsonb;
  v_amount numeric;
  v_payment_date date;
  v_payment_mode text;
begin
  if not public.is_organization_member(p_organization_id) then
    raise exception 'You are not a member of this organization.';
  end if;
  if jsonb_typeof(p_payment_history) is distinct from 'array' then
    raise exception 'Payment history must be a list.';
  end if;

  for v_payment in select value from jsonb_array_elements(p_payment_history)
  loop
    if jsonb_typeof(v_payment) is distinct from 'object'
       or nullif(btrim(v_payment ->> 'id'), '') is null
       or coalesce(v_payment ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$'
       or coalesce(v_payment ->> 'amount', '') !~ '^-?\d+(\.\d+)?$' then
      raise exception 'A payment history entry is invalid.';
    end if;
    v_amount := (v_payment ->> 'amount')::numeric;
    v_payment_date := (v_payment ->> 'date')::date;
    v_payment_mode := lower(btrim(coalesce(v_payment ->> 'paymentMode', '')));
    if v_amount = 0 or v_payment_mode not in ('', 'upi', 'cash', 'other') then
      raise exception 'A payment history entry has an invalid amount or payment mode.';
    end if;
  end loop;

  update public.stock_movements
  set payment_history = p_payment_history
  where id = p_id and organization_id = p_organization_id;
  if not found then
    raise exception 'The stock movement for payment history was not found.';
  end if;
end;
$$;

revoke all on function public.set_stock_movement_payment_history(uuid, uuid, jsonb) from public, anon;
grant execute on function public.set_stock_movement_payment_history(uuid, uuid, jsonb) to authenticated;
