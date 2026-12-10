-- Papperskorg: "Släng" markerar anteckningen som slängd i stället för att radera den.
-- deleted_at är null för vanliga anteckningar och tiden de slängdes för anteckningar i papperskorgen.

alter table public.documents add column deleted_at timestamptz null;

create index documents_deleted_at_idx on public.documents (deleted_at);

-- RLS: de fyra befintliga policyerna (owner select/insert/update/delete) gäller alla rader,
-- slängda som vanliga, och kontrollerar bara owner_id = auth.uid(). Ingen policy tittar på
-- deleted_at, så slängda anteckningar syns och kan återställas eller raderas bara av sin ägare.
-- Inget behöver ändras här; raden nedan är bara en kontroll att RLS fortfarande är påslaget.
alter table public.documents enable row level security;

-- Automatisk rensning: varje natt kl. 03:15 (UTC) raderas anteckningar som legat
-- i papperskorgen i mer än 30 dagar.
create extension if not exists pg_cron;

select cron.schedule(
  'documents-tom-papperskorg',
  '15 3 * * *',
  $$delete from public.documents where deleted_at < now() - interval '30 days'$$
);
