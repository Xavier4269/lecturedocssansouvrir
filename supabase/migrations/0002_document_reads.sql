-- =============================================================================
-- Lectio — « Marquer comme lu » : statut de lecture propre à chaque utilisateur.
-- Ré-exécutable sans risque (Supabase > SQL Editor), appliqué automatiquement au déploiement.
-- =============================================================================
create table if not exists lectio.document_reads (
  user_id     bigint not null references lectio.users(id) on delete cascade,
  document_id bigint not null references lectio.documents(id) on delete cascade,
  read_at     text not null default lectio.now_text(),
  primary key (user_id, document_id)
);
create index if not exists document_reads_document on lectio.document_reads(document_id);

alter table lectio.document_reads enable row level security;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on table lectio.document_reads from anon, authenticated;
  end if;
end $$;
