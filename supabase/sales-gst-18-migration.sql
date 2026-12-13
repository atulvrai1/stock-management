begin;

do $$
begin
  if not exists (
    select 1
    from public.organizations
    where id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
  ) then
    raise exception 'The configured organization was not found; no sales were changed.';
  end if;
end;
$$;

update public.stock_movement_lines
set gst_rate = 18
where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
  and movement_id in (
    select id
    from public.stock_movements
    where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
      and type = 'out'
  );

with sale_taxable as (
  select movement_id,
    round(sum(
      quantity * rate * (1 - coalesce(discount, 0) / 100)
    ), 2) as taxable_total
  from public.stock_movement_lines
  where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
  group by movement_id
)
update public.stock_movements movement
set total = round(
  sale_taxable.taxable_total + round(sale_taxable.taxable_total * 0.09, 2) * 2,
  2
)
from sale_taxable
where movement.id = sale_taxable.movement_id
  and movement.organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
  and movement.type = 'out';

create or replace function public.record_stock_movement(
  p_organization_id uuid,
  p_id uuid,
  p_type text,
  p_date date,
  p_reference text,
  p_party text,
  p_party_state text,
  p_lines jsonb,
  p_replace_existing boolean default false,
  p_consignee text default '',
  p_invoice_details jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total numeric;
  v_taxable_total numeric;
  v_tax_component numeric;
  v_item record;
  v_available numeric;
  v_gst_rate numeric;
  v_product_name text;
  v_product_unit text;
  v_existing_type text;
  v_existing_amount_paid numeric;
  v_payment_mode text;
  v_other_payment_method text;
  v_amount_paid numeric;
begin
  if not public.is_organization_member(p_organization_id) then
    raise exception 'You are not a member of this organization.';
  end if;

  if p_type is null or p_type not in ('in', 'out') then
    raise exception 'Movement type must be stock in or stock out.';
  end if;

  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'A movement must contain at least one product line.';
  end if;

  select type, amount_paid into v_existing_type, v_existing_amount_paid
  from public.stock_movements
  where id = p_id and organization_id = p_organization_id
  for update;

  if v_existing_type is not null and not coalesce(p_replace_existing, false) then
    return p_id;
  end if;

  if exists (
    select 1
    from jsonb_to_recordset(p_lines) as line(
      product_id uuid, quantity numeric, rate numeric, discount numeric,
      gst_rate numeric, entry_quantity numeric, entry_unit text, entry_rate numeric
    )
    where line.product_id is null or line.quantity is null or line.quantity <= 0
       or line.rate is null or line.rate < 0
       or coalesce(line.discount, 0) < 0 or coalesce(line.discount, 0) > 100
       or coalesce(line.gst_rate, 0) < 0 or coalesce(line.gst_rate, 0) > 100
       or (line.entry_quantity is not null and line.entry_quantity <= 0)
       or (line.entry_rate is not null and line.entry_rate < 0)
  ) then
    raise exception 'A movement contains an invalid quantity, rate, or discount.';
  end if;

  if exists (
    select 1
    from jsonb_to_recordset(p_lines) as line(product_id uuid, quantity numeric, rate numeric, discount numeric)
    left join public.products p
      on p.id = line.product_id and p.organization_id = p_organization_id
    where p.id is null
  ) then
    raise exception 'A product in this movement is not available in the organization.';
  end if;

  perform p.id
  from public.products p
  where p.organization_id = p_organization_id
    and p.id in (
      select line.product_id
      from jsonb_to_recordset(p_lines) as line(product_id uuid)
      union
      select line.product_id
      from public.stock_movement_lines line
      where line.organization_id = p_organization_id and line.movement_id = p_id
    )
  order by p.id
  for update of p;

  if p_type = 'out' then
    for v_item in
      select line.product_id, sum(line.quantity) as quantity
      from jsonb_to_recordset(p_lines) as line(product_id uuid, quantity numeric)
      group by line.product_id
    loop
      select p.stock, p.name, p.unit
      into v_available, v_product_name, v_product_unit
      from public.products p
      where p.id = v_item.product_id and p.organization_id = p_organization_id;
      if v_existing_type = 'in' then
        v_available := v_available - coalesce((
          select sum(old_line.quantity)
          from public.stock_movement_lines old_line
          where old_line.organization_id = p_organization_id
            and old_line.movement_id = p_id
            and old_line.product_id = v_item.product_id
        ), 0);
      elsif v_existing_type = 'out' then
        v_available := v_available + coalesce((
          select sum(old_line.quantity)
          from public.stock_movement_lines old_line
          where old_line.organization_id = p_organization_id
            and old_line.movement_id = p_id
            and old_line.product_id = v_item.product_id
        ), 0);
      end if;

      if v_item.quantity > v_available then
        raise exception 'Not enough % in stock. Available: % %.',
          v_product_name, v_available, v_product_unit;
      end if;
    end loop;
  end if;

  if p_type = 'out' then
    select round(sum(
      line.quantity * line.rate * (1 - coalesce(line.discount, 0) / 100)
    ), 2)
    into v_taxable_total
    from jsonb_to_recordset(p_lines) as line(
      product_id uuid, quantity numeric, rate numeric, discount numeric
    );
    v_tax_component := round(v_taxable_total * 0.09, 2);
    v_total := round(v_taxable_total + v_tax_component * 2, 2);
  else
    select round(sum(
      line.quantity * line.rate * (1 - coalesce(line.discount, 0) / 100)
        * (1 + coalesce(line.gst_rate, 0) / 100)
    ), 2)
    into v_total
    from jsonb_to_recordset(p_lines) as line(
      product_id uuid, quantity numeric, rate numeric, discount numeric, gst_rate numeric
    );
  end if;

  if p_invoice_details is null or jsonb_typeof(p_invoice_details) <> 'object' then
    raise exception 'Invoice payment details are invalid.';
  end if;
  v_payment_mode := lower(btrim(coalesce(p_invoice_details ->> 'payment_mode', '')));
  v_other_payment_method := btrim(coalesce(p_invoice_details ->> 'other_payment_method', ''));
  v_amount_paid := coalesce(nullif(p_invoice_details ->> 'amount_paid', '')::numeric, 0);
  if v_payment_mode not in ('', 'upi', 'cash', 'other') then
    raise exception 'Choose UPI, Cash, or Other as the payment mode.';
  end if;
  if v_amount_paid < 0
     or (v_amount_paid > round(v_total)
       and (v_existing_type is null or v_amount_paid > coalesce(v_existing_amount_paid, 0))) then
    raise exception 'Amount paid cannot exceed the rounded invoice total.';
  end if;
  if v_payment_mode = 'other' and v_other_payment_method = '' then
    raise exception 'Enter the other payment method.';
  end if;

  for v_item in
    select p.id as product_id, p.stock + changes.quantity as next_stock,
      p.name, p.unit, changes.quantity as adjustment
    from public.products p
    join (
      select product_id, sum(quantity) as quantity
      from (
        select old_line.product_id,
          case when v_existing_type = 'in' then -old_line.quantity else old_line.quantity end as quantity
        from public.stock_movement_lines old_line
        where v_existing_type is not null
          and old_line.organization_id = p_organization_id and old_line.movement_id = p_id
        union all
        select line.product_id,
          case when p_type = 'in' then line.quantity else -line.quantity end
        from jsonb_to_recordset(p_lines) as line(product_id uuid, quantity numeric)
      ) adjustments
      group by product_id
    ) changes on changes.product_id = p.id
    where p.organization_id = p_organization_id
  loop
    if v_item.next_stock < 0 then
      raise exception 'This correction would leave % with negative stock (available: % %).',
        v_item.name, v_item.next_stock, v_item.unit;
    end if;
    update public.products
    set stock = stock + v_item.adjustment
    where id = v_item.product_id and organization_id = p_organization_id;
  end loop;

  if v_existing_type is not null then
    update public.stock_movements
    set type = p_type, movement_date = p_date, reference = coalesce(p_reference, ''),
        party = coalesce(p_party, ''), party_state = coalesce(p_party_state, ''),
        consignee = coalesce(p_consignee, ''),
        payment_mode = v_payment_mode, other_payment_method = v_other_payment_method,
        amount_paid = v_amount_paid,
        credit_note_no = coalesce(p_invoice_details ->> 'credit_note_no', ''),
        e_way_bill_no = coalesce(p_invoice_details ->> 'e_way_bill_no', ''),
        original_invoice_no = coalesce(p_invoice_details ->> 'original_invoice_no', ''),
        original_invoice_date = coalesce(p_invoice_details ->> 'original_invoice_date', ''),
        other_references = coalesce(p_invoice_details ->> 'other_references', ''),
        buyer_order_no = coalesce(p_invoice_details ->> 'buyer_order_no', ''),
        buyer_order_date = coalesce(p_invoice_details ->> 'buyer_order_date', ''),
        dispatch_doc_no = coalesce(p_invoice_details ->> 'dispatch_doc_no', ''),
        dispatched_through = coalesce(p_invoice_details ->> 'dispatched_through', ''),
        destination = coalesce(p_invoice_details ->> 'destination', ''),
        terms_of_delivery = coalesce(p_invoice_details ->> 'terms_of_delivery', ''),
        total = v_total
    where id = p_id and organization_id = p_organization_id;
    delete from public.stock_movement_lines
    where organization_id = p_organization_id and movement_id = p_id;
  else
    insert into public.stock_movements(
      id, organization_id, created_by, type, movement_date, reference, party, party_state, consignee,
      payment_mode, other_payment_method, amount_paid, credit_note_no, e_way_bill_no, original_invoice_no, original_invoice_date,
      other_references, buyer_order_no, buyer_order_date, dispatch_doc_no, dispatched_through,
      destination, terms_of_delivery, total
    ) values (
      p_id, p_organization_id, auth.uid(), p_type, p_date,
      coalesce(p_reference, ''), coalesce(p_party, ''), coalesce(p_party_state, ''),
      coalesce(p_consignee, ''), v_payment_mode, v_other_payment_method, v_amount_paid,
      coalesce(p_invoice_details ->> 'credit_note_no', ''),
      coalesce(p_invoice_details ->> 'e_way_bill_no', ''),
      coalesce(p_invoice_details ->> 'original_invoice_no', ''),
      coalesce(p_invoice_details ->> 'original_invoice_date', ''),
      coalesce(p_invoice_details ->> 'other_references', ''),
      coalesce(p_invoice_details ->> 'buyer_order_no', ''),
      coalesce(p_invoice_details ->> 'buyer_order_date', ''),
      coalesce(p_invoice_details ->> 'dispatch_doc_no', ''),
      coalesce(p_invoice_details ->> 'dispatched_through', ''),
      coalesce(p_invoice_details ->> 'destination', ''),
      coalesce(p_invoice_details ->> 'terms_of_delivery', ''),
      v_total
    );
  end if;

  insert into public.stock_movement_lines(
    organization_id, movement_id, product_id, quantity, rate, discount, gst_rate,
    entry_quantity, entry_unit, entry_rate
  )
  select
    p_organization_id, p_id, line.product_id, line.quantity, line.rate,
    coalesce(line.discount, 0), case when p_type = 'out' then 18 else coalesce(line.gst_rate, 0) end,
    line.entry_quantity, line.entry_unit, line.entry_rate
  from jsonb_to_recordset(p_lines) as line(
    product_id uuid, quantity numeric, rate numeric, discount numeric, gst_rate numeric,
    entry_quantity numeric, entry_unit text, entry_rate numeric
  );

  for v_item in
    select line.product_id, sum(line.quantity) as quantity
    from jsonb_to_recordset(p_lines) as line(product_id uuid, quantity numeric)
    group by line.product_id
  loop
    select (line.value ->> 'rate')::numeric,
      coalesce((line.value ->> 'gst_rate')::numeric, 0)
    into v_available, v_gst_rate
    from jsonb_array_elements(p_lines) with ordinality as line(value, ordinal)
    where (line.value ->> 'product_id')::uuid = v_item.product_id
    order by line.ordinal desc
    limit 1;

    if p_type = 'in' then
      if not (coalesce(p_reference, '') = 'OPENING STOCK' and coalesce(p_party, '') = 'Opening balance') then
        update public.products
        set purchase_rate = v_available, gst_rate = v_gst_rate
        where id = v_item.product_id and organization_id = p_organization_id;
      end if;
    else
      update public.products
      set sale_rate = v_available
      where id = v_item.product_id and organization_id = p_organization_id;
    end if;
  end loop;

  return p_id;
end;
$$;

revoke all on function public.record_stock_movement(uuid, uuid, text, date, text, text, text, jsonb, boolean, text, jsonb) from public, anon;
grant execute on function public.record_stock_movement(uuid, uuid, text, date, text, text, text, jsonb, boolean, text, jsonb) to authenticated;

commit;
