-- Migratie: aanvullende beveiliging voor aanvragen zonder inlog (security check december 2026).
-- Uitvoeren NA migratie_beveiliging.sql. Eerst op het TESTPROJECT, daarna op productie.
-- Idempotent: kan veilig meerdere keren worden uitgevoerd.
--
-- Wat dit doet:
--   1. Leraren (niet ingelogd) mogen bij een nieuwe aanvraag alleen de velden van het
--      aanvraagformulier invullen. Velden als boekentip, afwijs_reden, besteld_op en binnen_op
--      kunnen ze niet meer meesturen.
--   2. Tekstvelden in een aanvraag hebben een maximale lengte, zodat niemand de database kan
--      volstoppen met enorme lappen tekst.
-- De coördinator (ingelogd) merkt hier niets van.

-- ---------- 1. Alleen de formuliervelden mogen worden ingevuld ----------
revoke insert on boeken from anon;
grant insert (naam_aanvrager, titel, auteur, isbn, prijs, categorie, groep, jeelo_thema,
              overig_thema, kleuters_thema, klas_of_kast, aantal, status, opmerking)
  on boeken to anon;

-- ---------- 2. Aanvraag-regel met lengtegrenzen ----------
drop policy if exists "leraren mogen een aanvraag indienen" on boeken;
create policy "leraren mogen een aanvraag indienen" on boeken
  for insert to anon
  with check (
    status = 'aangevraagd'
    and besteld_op is null
    and binnen_op is null
    and length(coalesce(titel, '')) between 1 and 300
    and length(coalesce(auteur, '')) <= 300
    and length(coalesce(naam_aanvrager, '')) between 1 and 100
    and length(coalesce(isbn, '')) <= 20
    and length(coalesce(opmerking, '')) <= 2000
    and length(coalesce(groep, '')) <= 100
    and length(coalesce(jeelo_thema, '')) <= 100
    and length(coalesce(overig_thema, '')) <= 100
    and length(coalesce(kleuters_thema, '')) <= 100
    and (prijs is null or (prijs >= 0 and prijs < 1000))
  );
