-- Gartenkarte: Datenbank-Setup für Supabase
-- Einmal komplett im Supabase-Dashboard unter "SQL Editor" ausführen.
-- Legt an: Gärten, Mitglieder mit Rollen, Einladungen per E-Mail, synchronisierte Daten,
-- privaten Fotospeicher und Zugriffsregeln (Row Level Security).
-- Rollen: owner (verwaltet Mitglieder), editor (darf ändern), viewer (nur lesen).
--
-- WICHTIG: Unten bei "garden_creators" die eigene E-Mail-Adresse eintragen. Nur diese Adressen
-- dürfen neue Gärten anlegen. Alle anderen können sich zwar registrieren, sehen und schreiben aber
-- nichts, solange sie nicht zu einem Garten eingeladen wurden.

create table if not exists public.gardens (
  id uuid primary key,
  name text not null default 'Garten',
  created_by uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.garden_members (
  garden_id uuid not null references public.gardens(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  email text,
  created_at timestamptz not null default now(),
  primary key (garden_id, user_id)
);

create table if not exists public.garden_invites (
  garden_id uuid not null references public.gardens(id) on delete cascade,
  email text not null check (email = lower(email)),
  role text not null check (role in ('editor', 'viewer')),
  invited_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (garden_id, email)
);

-- Wer darf neue Gärten anlegen? (Eingeladene brauchen keinen Eintrag)
create table if not exists public.garden_creators (
  email text primary key check (email = lower(email))
);
insert into public.garden_creators (email) values (lower(trim('DEINE-EMAIL@example.com'))) on conflict do nothing;

-- Alle Gartendaten als JSON-Datensätze: kind = garden | feature | photo | proposal
create table if not exists public.items (
  garden_id uuid not null references public.gardens(id) on delete cascade,
  id uuid not null,
  kind text not null check (kind in ('garden', 'feature', 'photo', 'proposal')),
  data jsonb,
  deleted boolean not null default false,
  client_updated_at bigint not null default 0,
  updated_by uuid default auth.uid(),
  server_updated_at timestamptz not null default clock_timestamp(),
  primary key (garden_id, id)
);
create index if not exists items_sync_idx on public.items (garden_id, server_updated_at);

create or replace function public.touch_item() returns trigger language plpgsql as $$
begin
  new.server_updated_at := clock_timestamp();
  new.updated_by := auth.uid();
  return new;
end $$;
drop trigger if exists items_touch on public.items;
create trigger items_touch before insert or update on public.items
  for each row execute function public.touch_item();

-- Hilfsfunktionen (security definer, damit die Regeln sich nicht gegenseitig blockieren)
create or replace function public.garden_role(gid uuid) returns text
language sql stable security definer set search_path = public as $$
  select role from public.garden_members where garden_id = gid and user_id = auth.uid()
$$;
create or replace function public.is_member(gid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.garden_role(gid) is not null
$$;
create or replace function public.can_write(gid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.garden_role(gid) in ('owner', 'editor'), false)
$$;
create or replace function public.can_create_garden() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.garden_creators where email = lower(coalesce(auth.jwt() ->> 'email', '')))
$$;
create or replace function public.is_owner(gid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.garden_role(gid) = 'owner', false)
$$;

-- Wer einen Garten anlegt, wird automatisch Eigentümer
create or replace function public.add_owner() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.garden_members (garden_id, user_id, role, email)
  values (new.id, new.created_by, 'owner', lower(coalesce(auth.jwt() ->> 'email', '')));
  return new;
end $$;
drop trigger if exists gardens_add_owner on public.gardens;
create trigger gardens_add_owner after insert on public.gardens
  for each row execute function public.add_owner();

-- Einladungen für die eigene E-Mail-Adresse annehmen
create or replace function public.accept_invites() returns setof uuid
language plpgsql security definer set search_path = public as $$
declare my_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if auth.uid() is null or my_email = '' then return; end if;
  return query
    insert into public.garden_members (garden_id, user_id, role, email)
    select i.garden_id, auth.uid(), i.role, my_email from public.garden_invites i where i.email = my_email
    on conflict (garden_id, user_id) do nothing
    returning garden_id;
  delete from public.garden_invites where email = my_email;
end $$;

alter table public.gardens enable row level security;
alter table public.garden_members enable row level security;
alter table public.garden_invites enable row level security;
alter table public.items enable row level security;
alter table public.garden_creators enable row level security; -- keine Policies: nur über das Dashboard änderbar

drop policy if exists gardens_select on public.gardens;
create policy gardens_select on public.gardens for select using (public.is_member(id) or created_by = auth.uid());
drop policy if exists gardens_insert on public.gardens;
create policy gardens_insert on public.gardens for insert with check (created_by = auth.uid() and public.can_create_garden());
drop policy if exists gardens_update on public.gardens;
create policy gardens_update on public.gardens for update using (public.can_write(id));
drop policy if exists gardens_delete on public.gardens;
create policy gardens_delete on public.gardens for delete using (public.is_owner(id));

drop policy if exists members_select on public.garden_members;
create policy members_select on public.garden_members for select using (public.is_member(garden_id));
drop policy if exists members_insert on public.garden_members;
create policy members_insert on public.garden_members for insert with check (public.is_owner(garden_id));
drop policy if exists members_update on public.garden_members;
create policy members_update on public.garden_members for update using (public.is_owner(garden_id) and user_id <> auth.uid());
drop policy if exists members_delete on public.garden_members;
create policy members_delete on public.garden_members for delete
  using ((public.is_owner(garden_id) and user_id <> auth.uid()) or (user_id = auth.uid() and role <> 'owner'));

drop policy if exists invites_select on public.garden_invites;
create policy invites_select on public.garden_invites for select
  using (public.is_owner(garden_id) or email = lower(coalesce(auth.jwt() ->> 'email', '')));
drop policy if exists invites_insert on public.garden_invites;
create policy invites_insert on public.garden_invites for insert with check (public.is_owner(garden_id));
drop policy if exists invites_delete on public.garden_invites;
create policy invites_delete on public.garden_invites for delete
  using (public.is_owner(garden_id) or email = lower(coalesce(auth.jwt() ->> 'email', '')));

drop policy if exists items_select on public.items;
create policy items_select on public.items for select using (public.is_member(garden_id));
drop policy if exists items_insert on public.items;
create policy items_insert on public.items for insert with check (public.can_write(garden_id));
drop policy if exists items_update on public.items;
create policy items_update on public.items for update using (public.can_write(garden_id)) with check (public.can_write(garden_id));

-- Fotospeicher: privater Bucket, Pfad <garden_id>/<photo_id>.jpg
insert into storage.buckets (id, name, public) values ('photos', 'photos', false)
  on conflict (id) do nothing;

drop policy if exists photos_select on storage.objects;
create policy photos_select on storage.objects for select
  using (bucket_id = 'photos' and public.is_member((storage.foldername(name))[1]::uuid));
drop policy if exists photos_insert on storage.objects;
create policy photos_insert on storage.objects for insert
  with check (bucket_id = 'photos' and public.can_write((storage.foldername(name))[1]::uuid));
drop policy if exists photos_delete on storage.objects;
create policy photos_delete on storage.objects for delete
  using (bucket_id = 'photos' and public.can_write((storage.foldername(name))[1]::uuid));

-- Live-Benachrichtigungen bei Änderungen
do $$ begin
  alter publication supabase_realtime add table public.items;
exception when duplicate_object then null; end $$;
