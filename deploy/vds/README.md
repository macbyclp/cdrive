# VDS kurulumu ve uzaktan güncelleme

Bu klasör, Cdrive'ı bir VDS'te Docker ile çalıştırmak içindir. Kurulumdan sonra **SSH'siz güncelleme** yapabilirsiniz:
**Yönetim → Güncelleme → Şimdi güncelle**.

## Mimari

```
Tarayıcı ──► cdrive (uygulama) ──HTTP + Bearer──► cdrive-updater ──docker.sock──► docker compose
                 │                                     │
                 └── GitHub API (yeni sürüm var mı?)   └── git fetch/reset → build → up -d → sağlık kontrolü
```

- **cdrive** (uygulama): yalnızca GitHub'dan yeni sürüm olup olmadığına bakar ve updater'a "güncelle" der. **Docker soketine erişimi yoktur.**
- **cdrive-updater** (sidecar): kodu çeker, imajı derler, konteyneri yeniden başlatır. Yalnızca compose ağından erişilir (port yayınlanmaz), Bearer belirteciyle korunur ve **yalnızca yapılandırılmış depo/dalı** günceller — dışarıdan komut, dal veya yol kabul etmez.

Bir güncellemenin adımları:

1. `git fetch` — zaten güncelse hiçbir şey yapmadan biter.
2. **Veritabanı yedeği** (`./backups/cdrive-<tarih>.sql.gz`, son 7 yedek tutulur; boş yedekte güncelleme iptal edilir).
3. Çalışan imaj `cdrive-app:rollback` olarak etiketlenir.
4. `git reset --hard origin/<dal>` ve `docker compose build cdrive`.
5. `docker compose up -d --no-deps cdrive` — migration'lar uygulama açılırken otomatik uygulanır.
6. Sağlık kontrolü (en çok 240 sn). **Sağlıklı açılmazsa otomatik olarak önceki sürüme dönülür.**

## İlk kurulum

```bash
mkdir -p ~/cdrive-deploy && cd ~/cdrive-deploy
git clone https://github.com/macbyclp/cdrive.git app
cp app/deploy/vds/docker-compose.yml .
```

`docker-compose.yml` içindeki tüm `replace-with-...` değerlerini doldurun. **`UPDATER_TOKEN` iki serviste (cdrive ve cdrive-updater) aynı olmalı:**

```bash
openssl rand -hex 32     # çıktıyı iki yere de yazın
```

Sonra:

```bash
docker compose up -d --build
```

Caddy/nginx ile `cdrive` servisinin 3001 portunu alan adınıza yönlendirin (bkz. compose dosyasındaki 5. adım). **`cdrive-updater`'ı dışarı açmayın.**

> **Büyük dosya yükleme:** istemci dosyayı 8 MB'lık parçalarla gönderir; ön tarafta (Caddy/nginx) en az **16 MB** istek gövdesi izin verin (nginx: `client_max_body_size 16m;`, varsayılanı 1 MB'tır ve yüklemeyi bozar). Yapay zekâ araçlarının tek istekle yüklediği dosyalar için (en çok 100 MB) `client_max_body_size 128m;` gerekir. Diski depolama volume'ünde yeterli boş alan bırakın; sunucu yüklemeden önce disk alanını denetler. Çok uzun süren ZIP çıkarma/oluşturma için vekil zaman aşımını (nginx: `proxy_read_timeout 900s;`) yükseltin.

Yönetim → **Güncelleme** sekmesi çalışan sürümü (commit) ve GitHub'daki son sürümü gösterir.

### Ortam değişkenleri

| Değişken | Nerede | Anlamı |
| --- | --- | --- |
| `UPDATER_URL` | cdrive | `http://cdrive-updater:9000` |
| `UPDATER_TOKEN` | cdrive + cdrive-updater | Ortak gizli anahtar (≥ 24 karakter) |
| `UPDATE_REPO` | cdrive | İzlenen GitHub deposu (varsayılan `macbyclp/cdrive`) |
| `UPDATE_BRANCH` | cdrive + cdrive-updater | İzlenen dal (varsayılan `main`) |
| `GITHUB_TOKEN` | cdrive (opsiyonel) | Özel depo veya API hız sınırı için |
| `KEEP_BACKUPS`, `HEALTH_TIMEOUT_S` | cdrive-updater (opsiyonel) | Yedek sayısı / sağlık bekleme süresi |
| `CLAMAV_HOST` | cdrive (opsiyonel) | ClamAV sunucu adı (compose profili için `clamav`); boşsa tarama kapalı |
| `CLAMAV_PORT` | cdrive (opsiyonel) | clamd TCP portu (varsayılan `3310`) |
| `CLAMAV_TIMEOUT_MS` | cdrive (opsiyonel) | Tarama soket zaman aşımı, ms (varsayılan `30000`) |

## Virüs taraması (ClamAV, isteğe bağlı)

`docker-compose.yml` içindeki `clamav` servisi varsayılan olarak başlamaz (`profiles: ["clamav"]`). Etkinleştirmek için `CLAMAV_HOST=clamav` tanımlayıp profili açın:

```bash
CLAMAV_HOST=clamav docker compose --profile clamav up -d
```

- **Kaynak gereksinimi:** ClamAV imza veritabanı ~1,5–2 GB RAM kullanır (`CLAMAV_MEM_LIMIT` ile ayarlanabilir). İlk açılışta imza veritabanı indirildiği için `clamd`'nin hazır olması 1–2 dakika sürebilir (`docker compose --profile clamav ps` ile `healthy` durumunu izleyin).
- **Fail-closed:** `CLAMAV_HOST` tanımlıyken `clamd` henüz hazır değilse veya erişilemiyorsa tüm dosya yüklemeleri güvenlik gereği `503` ile reddedilir.
- **Tespit davranışı:** Zararlı yazılım tespit edilen dosyalar kalıcı depolamaya yazılmadan `422` ile reddedilir ve denetim günlüğüne `VIRUS_DETECTED` olarak işlenir.
- **Ağ güvenliği:** `clamav` konteyneri dışarıya port yayınlamaz; yalnızca compose ağı üzerinden `cdrive` tarafından erişilir.

## Güvenlik notları

- Updater'a bağlanan **docker soketi sunucuda root eşdeğeri yetkidir.** Bu yüzden updater ayrı, küçük bir servistir, portu yayınlanmaz ve token'sız hiçbir şey yapmaz.
- Güncelleme yalnızca **ADMIN** rolüyle başlatılabilir ve denetim kaydına yazılır (`SETTINGS_UPDATE`).
- `main` dalına gelen her şey bir sonraki güncellemede canlıya gider. Dalı korumalı tutun (PR + CI). İsterseniz `UPDATE_BRANCH` ile ayrı bir `production` dalını izleyin.
- Sürümü sabitlemek/geri almak istiyorsanız `UPDATE_BRANCH`'i bir dala, o dalı da istediğiniz commit'e taşıyın.

## Sorun giderme

- **"Güncelleme servisi yapılandırılmamış"** — `UPDATER_URL`/`UPDATER_TOKEN` cdrive servisinde ayarlı değil.
- **"Güncelleme servisine ulaşılamıyor"** — `docker compose ps` ile `cdrive-updater` çalışıyor mu bakın; token iki serviste aynı mı kontrol edin; günlük: `docker logs cdrive-updater`.
- **Sürüm kartında commit "?"** — imaj elle (`up --build`) derlenmiş; ilk uzaktan güncellemeden sonra dolar. Güncelleme yine çalışır.
- **Güncelleme "geri alındı"** — yeni sürüm sağlıklı açılmadı; günlük panelde görünür. Migration'lar ileri yönlüdür; veritabanı şemasını da geri almak gerekirse yedekten dönün:
  ```bash
  gunzip -c backups/cdrive-<tarih>.sql.gz | docker exec -i cdrive-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" cdrive'
  ```
- **Updater'ın kendisini güncellemek** (nadiren gerekir): `cd ~/cdrive-deploy && docker compose up -d --build cdrive-updater`.
- Yerelde akışı denemek için: `UPDATER_DRY_RUN=1 UPDATER_TOKEN=<24+ karakter> node app/deploy/vds/updater/updater.mjs` — komutları çalıştırmadan yalnızca günlüğe yazar.
