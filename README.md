# Hvidovre — Finansanalyse

Interaktivt analyse-dashboard for Hvidovre Kommunes finansieringsgrundlag. Målgruppe: den kommunale direktion.

**Alle tal læses direkte fra CSV-filerne i `data/` ved indlæsning — der er ingen hardkodede tal i koden.** Parseren udleder serier, indeks og alle afledte beregninger fra CSV, så tallene altid afspejler den seneste CSV. Udskiftes en CSV, opdaterer dashboardet sig selv.

## Indhold

```
index.html                 – struktur (topbar, sidemenu, hovedområde)
css/styles.css             – Hvidovre grafisk profil (blå #004890 / orange #fe8f48)
js/app.js                  – CSV-parser + alle beregninger + rendering (ét sted, kommenteret)
data/finansieringsgrundlag.csv   – PRIMÆR kilde (Dataproces, faste 2027-priser, semikolon)
data/befolkningsprognose.csv     – kommunens egen prognose (skoledistrikt × alder) → nybyggeri-scenariet
CNAME                      – analyse.astrup.org (GitHub Pages custom domain)
.nojekyll                  – deaktiverer Jekyll-behandling på GitHub Pages
```

## Sådan kører du lokalt

Fetch af CSV virker **ikke** på `file://` (browserens CORS). Start en lille webserver i mappen:

```bash
python -m http.server 8000
```

Åbn derefter <http://localhost:8000>. (Node-alternativ: `npx serve` eller `npx http-server -p 8000`.)

## Sådan opdaterer du tallene

1. Træk en ny CSV fra Dataproces / KL's Tilskudsmodel.
2. Gem den som `data/finansieringsgrundlag.csv` (samme sektions-/kolonneformat: semikolon, dansk talformat, år i kolonnerne).
3. Genindlæs siden. Parseren læser årskolonnerne **dynamisk** pr. sektion, så flere/færre år eller et nyt basisår håndteres automatisk. Basisår og prisniveau læses fra CSV'ens metadata-header.
4. Ny befolkningsprognose: erstat `data/befolkningsprognose.csv` (kolonner `SKOLEDISTR;ALDER;<år…>`).

Er en forventet række omdøbt eller fjernet i CSV'en, noteres det i browserkonsollen (`Databemærkninger`), og panelet fejler pænt frem for at crashe.

## Scenarie-skifter

Øverst skiftes mellem **DST-prognose** og **Kommunens egen prognose (nybyggeri)**:

- **Emne 2 (Befolkning):** Hvidovre-data skifter mellem DST-CSV og kommunens egen prognose (aggregeret sum over alle skoledistrikter og enkeltårgange). Landstallet holdes altid på DST.
- **Emne 1 (Indkomstskat) og Emne 3 (Provenutab):** de kvantitative tal er beregnet på DST-befolkningen. Under nybyggeri-scenariet vises en fremhævet fortolkende note i stedet for ændrede tal — indtil en faste-priser-kørsel med egen prognose foreligger.

Er `befolkningsprognose.csv` ikke til stede, deaktiveres nybyggeri-scenariet automatisk (knappen bliver inaktiv), og resten af dashboardet fungerer uændret.

## Valgfrie paneler (eksterne kilder)

Tre paneler bygger på kilder uden for de to CSV'er og medtages kun, hvis den tilhørende datafil lægges i `data/`:

| Panel | Fil | Kilde |
|-------|-----|-------|
| 1.D Udskrivningsgrundlag | `data/udskrivningsgrundlag.csv` | KL's Tilskudsmodel, Tabel 5 |
| 2.C Dobbelt-kilde-validering | `data/frkm126.csv` | DST FRKM126/FRDK126 |
| 4.D Indkomst pr. person | `data/indkomst_pr_person.csv` | DST INDKP101 |

Mangler filen, vises et diskret "ikke medtaget"-kort — layoutet brækker ikke.

## Datagrundlag og forbehold

- Prisniveau: **faste 2027-priser** (læses fra CSV-metadata). 2021–2026 er realiseret, 2027 er beregnet budgetår, 2028– er fremskrivning.
- Provenutab-dekomponeringen er additiv og eksakt (headcount + sammensætning = samlet afvigelse) og opgøres altid på DST-befolkningen.
- Bemærk: udtrækket kan vise et andet mønster end tidligere kørsler (fx Hvidovre der følger/overhaler landsudviklingen på absolut indkomstskat). Prosaen genereres dynamisk fra tallene og tilpasser sig automatisk.

## Deployment (GitHub Pages → analyse.astrup.org)

1. Push repoet (inkl. `data/`, `CNAME`, `.nojekyll`) til GitHub.
2. Settings → Pages → Source: `main` / rod.
3. Custom domain: `analyse.astrup.org` (CNAME-filen sætter dette). Slå **Enforce HTTPS** til, når certifikatet er udstedt.
4. DNS: opret et `CNAME`-record hos astrup.org-registrar: `analyse` → `<bruger>.github.io`.
