# Bağımlılık incelemesi - Aralık 2026

Dal: `chore/deps-major-review`. Çalışma zamanı: Node 22 (Dockerfile `node:22-alpine`).

## Önemli not: archiver / exceljs / pptxgenjs

`npm outdated` bu üç paket için daha yeni bir major göstermiyor; zaten en güncel majorlarda
(archiver ^8, exceljs ^4.4, pptxgenjs ^4.0.1). Kullanım yerleri:

- archiver: `src/app/api/folders/[id]/download/route.ts`, `src/lib/zip-pack.ts` (`ZipArchive`)
- exceljs: `src/app/api/orders/export/route.ts`, `src/lib/blank-templates.ts`, `src/lib/claude.ts`
- pptxgenjs: `src/lib/blank-templates.ts`

## Yeni major'u olan paketler

| Paket | Mevcut -> Son | Kullanım | Karar |
|---|---|---|---|
| dotenv | 17.4.2 -> 18.0.10 | yalnız `tests/setup.ts` (dev) | YÜKSELTİLDİ (18.0.10) |
| vitest | 4.1.10 -> 5.1.2 | test çalıştırıcı (dev) | YÜKSELTİLDİ |
| @vitest/coverage-v8 | 4.1.10 -> 5.1.2 | coverage (dev) | YÜKSELTİLDİ (vitest ile aynı sürüm şart) |
| @types/node | 20 -> 22 (son: 26) | tip tanımları | YÜKSELTİLDİ, 22'ye. vitest 5 peer'i `^22 \|\| >=24` ister; 22 çalışma zamanıyla (Node 22) eşleşir. 26 çalışma zamanından ileri olduğu için seçilmedi |
| eslint | 9.39.5 -> 10.16.0 | lint | TUTULDU: `eslint-config-next` içindeki eslint-plugin-react ESLint 10 ile çalışmıyor (`contextOrFilename.getFilename is not a function`), `npm run lint` kırılıyor |
| typescript | 5.9.3 -> 7.0.2 | derleyici | TUTULDU: typecheck/build geçiyor ama `npm run lint` kırılıyor (typescript-eslint TS 7'yi desteklemiyor) |
| next, react, react-dom, @prisma/client, prisma, nodemailer, zod, adm-zip | - | - | Kapsam dışı (başka yerde ele alınıyor) |

Doğrulama (her yükseltme sonrası ve son durumda): `npm run typecheck`, `npm run lint`,
`npx vitest run tests/unit` (28 dosya, 213 test), `npm run build` hepsi başarılı.

## Kalan `npm audit --omit=dev` bulguları

Yükseltmelerden sonra 14 açık (5 moderate, 8 high, 1 critical); bu işte değişmedi, çünkü
dev bağımlılıkları yükseltildi. Önemli olanlar:

- adm-zip <=0.6.0 (7 advisory): başka işte ele alınıyor (0.6.1 var).
- nodemailer: SMTP yanıt ayrıştırma DoS; başka işte ele alınıyor.
- zod <4.6.6: bellek tüketimi; başka işte ele alınıyor (4.6.7 var).
- sharp <=0.35.5-rc.1 (libheif/librsvg): `npm audit fix` ile giderilebilir, ayrıca değerlendirilmeli.
- source-map-js, brace-expansion (exceljs ve readdir-glob altında): `npm audit fix` ile giderilebilir.
- image-size (pptxgenjs üzerinden) ve uuid <11.1.1 (exceljs'in iç bağımlılığı), minimatch (archiver -> readdir-glob):
  `npm audit fix --force` bunları SÜRÜM DÜŞÜRMEYLE "çözüyor" (exceljs@3.4.0, pptxgenjs@4.0.0, archiver@7.0.1);
  kabul edilmemeli. Bunlar üst paketlerin yeni sürümünü beklemeli veya `overrides` ile ele alınmalı.
