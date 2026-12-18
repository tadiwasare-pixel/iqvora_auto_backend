create extension if not exists pgcrypto;

create table if not exists public.scraper_jobs (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  total_topics integer not null default 0,
  status text not null default 'queued' check (status in ('queued','running','paused','completed','failed')),
  created_at timestamptz not null default now(),
  started_at timestamptz
);

create table if not exists public.scraper_topics (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.scraper_jobs(id) on delete cascade,
  topic text not null,
  status text not null default 'pending' check (status in ('pending','processing','done','failed')),
  error_message text,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique(job_id, topic)
);
create index if not exists scraper_topics_queue_idx on public.scraper_topics(job_id, status, id);

create table if not exists public.scraper_records (
  id bigint generated always as identity primary key,
  topic_id bigint references public.scraper_topics(id),
  job_id uuid references public.scraper_jobs(id),
  topic text not null,
  question text not null,
  answer text not null,
  sources jsonb not null default '[]'::jsonb,
  providers jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists scraper_records_topic_idx on public.scraper_records using gin (to_tsvector('english', topic || ' ' || question || ' ' || answer));

create table if not exists public.scraper_events (
  id bigint generated always as identity primary key,
  level text not null default 'info',
  message text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create table if not exists public.provider_usage (
  id bigint generated always as identity primary key,
  provider text not null,
  topic_id bigint,
  job_id uuid,
  status text not null,
  created_at timestamptz not null default now()
);

create or replace function public.claim_next_topic(p_job_id uuid)
returns setof public.scraper_topics
language plpgsql
security definer
set search_path = public
as $$
declare claimed public.scraper_topics;
begin
  select * into claimed
  from public.scraper_topics
  where job_id = p_job_id and status = 'pending'
  order by id
  for update skip locked
  limit 1;
  if claimed.id is null then return; end if;
  update public.scraper_topics set status = 'processing'
  where id = claimed.id
  returning * into claimed;
  return next claimed;
end;
$$;

-- Enable RLS. Backend uses the service-role key; never expose it to the browser.
alter table public.scraper_jobs enable row level security;
alter table public.scraper_topics enable row level security;
alter table public.scraper_records enable row level security;
alter table public.scraper_events enable row level security;
alter table public.provider_usage enable row level security;
