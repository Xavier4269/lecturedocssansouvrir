-- =============================================================================
-- Lectio — gras et italique dans le texte extrait.
-- La mise en forme est portée par 4 caractères à usage privé (U+E000 à U+E003) ;
-- ils sont retirés avant l'indexation de la recherche. Ré-exécutable sans risque.
-- =============================================================================
create or replace function lectio.documents_search_update() returns trigger
language plpgsql set search_path = lectio, pg_catalog as $$
declare
  plain text := translate(coalesce(new.content_text, ''), chr(57344) || chr(57345) || chr(57346) || chr(57347), '');
begin
  begin
    new.search_vector := setweight(to_tsvector('french', coalesce(new.title, '')), 'A')
                      || setweight(to_tsvector('french', left(plain, 200000)), 'B');
  exception when program_limit_exceeded then
    new.search_vector := setweight(to_tsvector('french', coalesce(new.title, '')), 'A')
                      || setweight(to_tsvector('french', left(plain, 20000)), 'B');
  end;
  return new;
end $$;
