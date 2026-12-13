-- Add review data to the confirmed organization without replacing existing rows.
-- Safe to run again: deterministic IDs prevent duplicate products and movements.
do $$
declare
  v_org_id uuid := 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c';
  v_user_id uuid;
  v_product_index integer;
  v_movement_index integer;
  v_line_index integer;
  v_line_count integer;
  v_product_id uuid;
  v_movement_id uuid;
  v_type text;
  v_quantity numeric;
  v_rate numeric;
  v_discount numeric;
  v_gst_rate numeric;
  v_line_total numeric;
  v_total numeric;
  v_amount_paid numeric;
  v_payment_mode text;
begin
  if not exists (
    select 1
    from public.organizations
    where id = v_org_id
  ) then
    raise exception 'The configured review organization was not found.';
  end if;

  select user_id
  into v_user_id
  from public.organization_members
  where organization_id = v_org_id
  order by user_id
  limit 1;

  if v_user_id is null then
    raise exception 'The review organization has no member to assign as the sample transaction creator.';
  end if;

  for v_product_index in 1..100 loop
    insert into public.products (
      id,
      organization_id,
      name,
      hsn,
      unit,
      gst_rate,
      stock,
      min_stock,
      purchase_rate,
      sale_rate
    )
    values (
      md5(v_org_id::text || ':review-product-' || lpad(v_product_index::text, 3, '0'))::uuid,
      v_org_id,
      'Review Product ' || lpad(v_product_index::text, 3, '0'),
      '',
      'pcs',
      (array[5, 12, 18, 28])[((v_product_index - 1) % 4) + 1],
      0,
      5 + (v_product_index % 10),
      50 + (v_product_index * 7),
      round((50 + (v_product_index * 7)) * 1.25, 2)
    )
    on conflict (id) do nothing;
  end loop;

  for v_movement_index in 1..30 loop
    v_type := case when v_movement_index <= 15 then 'in' else 'out' end;
    v_movement_id := md5(v_org_id::text || ':review-movement-' || lpad(v_movement_index::text, 3, '0'))::uuid;

    if exists (
      select 1
      from public.stock_movements
      where id = v_movement_id
    ) then
      continue;
    end if;

    if v_type = 'in' then
      v_payment_mode := case v_movement_index % 3
        when 0 then 'upi'
        when 1 then 'cash'
        else 'other'
      end;
    else
      v_payment_mode := case v_movement_index % 3
        when 0 then 'cash'
        when 1 then 'upi'
        else 'other'
      end;
    end if;

    insert into public.stock_movements (
      id,
      organization_id,
      created_by,
      type,
      movement_date,
      reference,
      party,
      party_state,
      consignee,
      payment_mode,
      other_payment_method,
      amount_paid,
      total
    )
    values (
      v_movement_id,
      v_org_id,
      v_user_id,
      v_type,
      current_date - ((v_movement_index - 1) % 30),
      case when v_type = 'in'
        then 'DEMO-PUR-' || lpad(v_movement_index::text, 3, '0')
        else 'DEMO-SALE-' || lpad((v_movement_index - 15)::text, 3, '0')
      end,
      case when v_type = 'in'
        then 'Demo Supplier ' || lpad(((v_movement_index - 1) % 5 + 1)::text, 2, '0')
        else 'Demo Buyer ' || lpad(((v_movement_index - 16) % 8 + 1)::text, 2, '0')
      end,
      'Bihar',
      case when v_type = 'out'
        then 'Demo Consignee ' || lpad((v_movement_index - 15)::text, 3, '0')
        else ''
      end,
      v_payment_mode,
      case when v_payment_mode = 'other' then 'Bank transfer' else '' end,
      0,
      0
    );

    v_total := 0;
    if v_type = 'in' and v_movement_index <= 10 then
      v_line_count := 10;
    elsif v_type = 'in' then
      v_line_count := 4;
    else
      v_line_count := 7;
    end if;

    for v_line_index in 1..v_line_count loop
      if v_type = 'in' and v_movement_index <= 10 then
        v_product_index := ((v_movement_index - 1) * 10) + v_line_index;
      elsif v_type = 'in' then
        v_product_index := (((v_movement_index - 11) * 4 + v_line_index - 1) % 100) + 1;
      else
        v_product_index := (((v_movement_index - 16) * 7 + v_line_index - 1) % 100) + 1;
      end if;

      v_product_id := md5(v_org_id::text || ':review-product-' || lpad(v_product_index::text, 3, '0'))::uuid;
      select
        case when v_type = 'in' then purchase_rate else sale_rate end,
        gst_rate
      into v_rate, v_gst_rate
      from public.products
      where id = v_product_id
        and organization_id = v_org_id
      for update;

      if not found then
        raise exception 'Review product % is missing.', v_product_index;
      end if;

      if v_type = 'out' then
        v_gst_rate := 18;
      end if;

      v_quantity := case when v_type = 'in'
        then 10 + ((v_movement_index + v_line_index) % 10)
        else 1 + ((v_movement_index + v_line_index) % 3)
      end;
      v_discount := ((v_movement_index + v_line_index) % 4) * 2.5;
      if v_type = 'out' then
        v_line_total := v_quantity * v_rate * (1 - v_discount / 100);
      else
        v_line_total := round(
          v_quantity * v_rate * (1 - v_discount / 100) * (1 + v_gst_rate / 100),
          2
        );
      end if;
      v_total := v_total + v_line_total;

      insert into public.stock_movement_lines (
        organization_id,
        movement_id,
        product_id,
        quantity,
        rate,
        discount,
        gst_rate
      )
      values (
        v_org_id,
        v_movement_id,
        v_product_id,
        v_quantity,
        v_rate,
        v_discount,
        v_gst_rate
      );

      update public.products
      set stock = stock + case when v_type = 'in' then v_quantity else -v_quantity end
      where id = v_product_id
        and organization_id = v_org_id
        and (v_type = 'in' or stock >= v_quantity);

      if not found then
        raise exception 'Insufficient sample stock for Review Product %.', v_product_index;
      end if;
    end loop;

    if v_type = 'out' then
      v_total := round(v_total, 2);
      v_total := round(v_total + 2 * round(v_total * 0.09, 2), 2);
    end if;

    v_amount_paid := case v_movement_index % 3
      when 0 then round(v_total)
      when 1 then floor(round(v_total) / 2)
      else 0
    end;

    update public.stock_movements
    set total = round(v_total, 2),
        amount_paid = v_amount_paid
    where id = v_movement_id
      and organization_id = v_org_id;
  end loop;

  raise notice 'Review data is ready: 100 products, 15 purchases, and 15 sales. Existing records were preserved.';
end;
$$;

select
  (select count(*)
   from public.products
   where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
     and name like 'Review Product %') as review_products,
  (select count(*)
   from public.stock_movements
   where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
     and reference like 'DEMO-PUR-%') as demo_purchases,
  (select count(*)
   from public.stock_movements
   where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
     and reference like 'DEMO-SALE-%') as demo_sales,
  (select coalesce(sum(greatest(round(total) - amount_paid, 0)), 0)
   from public.stock_movements
   where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
     and reference like 'DEMO-SALE-%') as due_from_demo_buyers,
  (select coalesce(sum(greatest(round(total) - amount_paid, 0)), 0)
   from public.stock_movements
   where organization_id = 'e43b5f3c-89d2-40a6-8c69-d949114a9b7c'
     and reference like 'DEMO-PUR-%') as due_to_demo_suppliers;
