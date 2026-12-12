-- Run this file in the Supabase SQL Editor for a new project.

create extension if not exists pgcrypto;

create table if not exists public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  created_at timestamptz not null default now()
);

create table if not exists public.organization_members (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);

create table if not exists public.products (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  hsn text not null default '',
  unit text not null check (length(trim(unit)) > 0),
  pieces_per_box integer check (pieces_per_box is null or pieces_per_box > 0),
  gst_rate numeric not null default 0 check (gst_rate >= 0 and gst_rate <= 100),
  stock numeric not null default 0 check (stock >= 0),
  min_stock numeric not null default 0 check (min_stock >= 0),
  purchase_rate numeric not null default 0 check (purchase_rate >= 0),
  sale_rate numeric not null default 0 check (sale_rate >= 0),
  created_at timestamptz not null default now(),
  unique (organization_id, id)
);

create table if not exists public.stock_movements (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  type text not null check (type in ('in', 'out')),
  movement_date date not null,
  reference text not null default '',
  party text not null default '',
  party_state text not null default '',
  total numeric not null check (total >= 0),
  created_at timestamptz not null default now(),
  unique (organization_id, id)
);

create table if not exists public.stock_movement_lines (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  movement_id uuid not null,
  product_id uuid not null,
  quantity numeric not null check (quantity > 0),
  rate numeric not null check (rate >= 0),
  discount numeric not null default 0 check (discount >= 0 and discount <= 100),
  gst_rate numeric not null default 0 check (gst_rate >= 0 and gst_rate <= 100),
  entry_quantity numeric check (entry_quantity is null or entry_quantity > 0),
  entry_unit text,
  entry_rate numeric check (entry_rate is null or entry_rate >= 0),
  foreign key (organization_id, movement_id)
    references public.stock_movements(organization_id, id) on delete cascade,
  foreign key (organization_id, product_id)
    references public.products(organization_id, id)
);

alter table public.products
  add column if not exists pieces_per_box integer
  check (pieces_per_box is null or pieces_per_box > 0);
alter table public.products
  add column if not exists gst_rate numeric not null default 0
  check (gst_rate >= 0 and gst_rate <= 100);
alter table public.stock_movements
  add column if not exists party_state text not null default '';
alter table public.stock_movement_lines
  add column if not exists entry_quantity numeric
  check (entry_quantity is null or entry_quantity > 0);
alter table public.stock_movement_lines
  add column if not exists gst_rate numeric not null default 0
  check (gst_rate >= 0 and gst_rate <= 100);
alter table public.stock_movement_lines
  add column if not exists entry_unit text;
alter table public.stock_movement_lines
  add column if not exists entry_rate numeric
  check (entry_rate is null or entry_rate >= 0);

create index if not exists stock_movements_org_date_idx
  on public.stock_movements(organization_id, movement_date desc);
create index if not exists stock_movement_lines_movement_idx
  on public.stock_movement_lines(organization_id, movement_id);

create or replace function public.is_organization_member(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.organization_members m
    where m.organization_id = p_organization_id
      and m.user_id = auth.uid()
  );
$$;

revoke all on function public.is_organization_member(uuid) from public, anon;
grant execute on function public.is_organization_member(uuid) to authenticated;

alter table public.organizations enable row level security;
alter table public.organization_members enable row level security;
alter table public.products enable row level security;
alter table public.stock_movements enable row level security;
alter table public.stock_movement_lines enable row level security;

drop policy if exists "members can read their organizations" on public.organizations;
create policy "members can read their organizations"
  on public.organizations for select to authenticated
  using (public.is_organization_member(id));

drop policy if exists "users can read their memberships" on public.organization_members;
create policy "users can read their memberships"
  on public.organization_members for select to authenticated
  using (user_id = auth.uid());

drop policy if exists "members can read products" on public.products;
create policy "members can read products"
  on public.products for select to authenticated
  using (public.is_organization_member(organization_id));

drop policy if exists "members can create products" on public.products;
create policy "members can create products"
  on public.products for insert to authenticated
  with check (
    public.is_organization_member(organization_id)
    and stock = 0
    and purchase_rate = 0
    and sale_rate = 0
  );

drop policy if exists "members can update product details" on public.products;
create policy "members can update product details"
  on public.products for update to authenticated
  using (public.is_organization_member(organization_id))
  with check (public.is_organization_member(organization_id));

drop policy if exists "members can read movements" on public.stock_movements;
create policy "members can read movements"
  on public.stock_movements for select to authenticated
  using (public.is_organization_member(organization_id));

drop policy if exists "members can read movement lines" on public.stock_movement_lines;
create policy "members can read movement lines"
  on public.stock_movement_lines for select to authenticated
  using (public.is_organization_member(organization_id));

revoke all on public.organizations from anon, authenticated;
revoke all on public.organization_members from anon, authenticated;
revoke all on public.products from anon, authenticated;
revoke all on public.stock_movements from anon, authenticated;
revoke all on public.stock_movement_lines from anon, authenticated;

grant select on public.organizations, public.organization_members to authenticated;
grant select on public.products, public.stock_movements, public.stock_movement_lines to authenticated;
grant insert (id, organization_id, name, hsn, unit, pieces_per_box, gst_rate, min_stock)
  on public.products to authenticated;
grant update (name, hsn, unit, min_stock)
  on public.products to authenticated;

drop function if exists public.record_stock_movement(uuid, uuid, text, date, text, text, jsonb, boolean);

create or replace function public.record_stock_movement(
  p_organization_id uuid,
  p_id uuid,
  p_type text,
  p_date date,
  p_reference text,
  p_party text,
  p_party_state text,
  p_lines jsonb,
  p_replace_existing boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total numeric;
  v_item record;
  v_available numeric;
  v_gst_rate numeric;
  v_product_name text;
  v_product_unit text;
  v_existing_type text;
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

  select type into v_existing_type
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

  select round(sum(
    line.quantity * line.rate * (1 - coalesce(line.discount, 0) / 100)
      * (1 + coalesce(line.gst_rate, 0) / 100)
  ), 2)
  into v_total
  from jsonb_to_recordset(p_lines) as line(
    product_id uuid, quantity numeric, rate numeric, discount numeric, gst_rate numeric
  );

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
        party = coalesce(p_party, ''), party_state = coalesce(p_party_state, ''), total = v_total
    where id = p_id and organization_id = p_organization_id;
    delete from public.stock_movement_lines
    where organization_id = p_organization_id and movement_id = p_id;
  else
    insert into public.stock_movements(
      id, organization_id, created_by, type, movement_date, reference, party, party_state, total
    ) values (
      p_id, p_organization_id, auth.uid(), p_type, p_date,
      coalesce(p_reference, ''), coalesce(p_party, ''), coalesce(p_party_state, ''), v_total
    );
  end if;

  insert into public.stock_movement_lines(
    organization_id, movement_id, product_id, quantity, rate, discount, gst_rate,
    entry_quantity, entry_unit, entry_rate
  )
  select
    p_organization_id, p_id, line.product_id, line.quantity, line.rate,
    coalesce(line.discount, 0), coalesce(line.gst_rate, 0), line.entry_quantity, line.entry_unit, line.entry_rate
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
      set sale_rate = v_available, gst_rate = v_gst_rate
      where id = v_item.product_id and organization_id = p_organization_id;
    end if;
  end loop;

  return p_id;
end;
$$;

revoke all on function public.record_stock_movement(uuid, uuid, text, date, text, text, text, jsonb, boolean) from public, anon;
grant execute on function public.record_stock_movement(uuid, uuid, text, date, text, text, text, jsonb, boolean) to authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'products'
  ) then
    alter publication supabase_realtime add table public.products;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'stock_movements'
  ) then
    alter publication supabase_realtime add table public.stock_movements;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'stock_movement_lines'
  ) then
    alter publication supabase_realtime add table public.stock_movement_lines;
  end if;
end;
$$;

-- After creating users in Authentication, add them to the shared organization:
-- insert into public.organizations(name) values ('Your Business') returning id;
-- insert into public.organization_members(organization_id, user_id, role)
-- values ('<organization UUID>', '<Supabase Auth user UUID>', 'owner');
