-- Release manifest table for Android & Desktop OTA updates.
create table if not exists public.releases (
  id bigserial primary key,
  platform text not null,
  channel text not null default 'stable',
  version text not null,
  version_code integer not null default 0,
  mandatory boolean not null default false,
  release_notes text not null default '',
  download_url text not null,
  sha256 text not null default '',
  size_bytes bigint not null default 0,
  signature text not null default '',
  published_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create unique index if not exists idx_releases_platform_channel_version
  on public.releases (platform, channel, version);

create index if not exists idx_releases_lookup
  on public.releases (platform, channel, published_at desc);
