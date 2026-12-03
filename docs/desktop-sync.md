# Masaüstü eşitleme (PC → Cdrive)

Bilgisayarındaki bir dosyayı Cdrive'daki bir dosyaya bağlarsın; dosyayı her kaydedişinde içerik Cdrive'a **yeni sürüm** olarak gönderilir.
Sürümler Cdrive'dan geri yüklenebilir. Yön tek taraflıdır (PC → Cdrive); Cdrive'daki hiçbir dosya silinmez.

## Kurulum

1. Hesap ayarları → *Yapay zekâ bağlantısı* bölümünden bir erişim anahtarı oluştur (`cdrv_…`). Kartta *Masaüstü eşitleme* altında hazır komutlar var.
2. Node.js 18+ gerekli. `cdrive-sync.mjs` ve `lib.mjs` dosyalarını aynı klasöre indir (`/cdrive-sync/cdrive-sync.mjs`, `/cdrive-sync/lib.mjs`).
3. PowerShell:

```powershell
$env:CDRIVE_URL = "https://cdrive.ornek.com"
$env:CDRIVE_TOKEN = "cdrv_…"
node cdrive-sync.mjs link "$HOME\Desktop\rapor.xlsx"   # yükler ve bağlar
node cdrive-sync.mjs watch                             # değişiklikleri sürekli gönderir
```

Bağlantılar `~/.cdrive-sync.json` dosyasında tutulur (`CDRIVE_SYNC_STATE` ile değiştirilebilir). Anahtar bu dosyaya yazılmaz.

Otomatik başlatma: Windows'ta `shell:startup` klasörüne bir kısayol (`node C:\...\cdrive-sync.mjs watch`) ya da Görev Zamanlayıcı'da "oturum açıldığında"
çalışan bir görev; `CDRIVE_URL` / `CDRIVE_TOKEN` kullanıcı ortam değişkeni olarak kayıtlı olmalı.

## Komutlar

| Komut | Açıklama |
| --- | --- |
| `link <yol> [--folder <id>] [--name <ad>]` | Dosyayı yükler (aynı klasörde aynı adlı dosya varsa onun yeni sürümü olur) ve bağlar |
| `link <yol> --file <dosyaId>` | Mevcut bir Cdrive dosyasına bağlar; yerel içerik yeni sürüm olarak gönderilir (**yerel dosya kazanır**) |
| `unlink <yol>` | Bağlantıyı kaldırır; Cdrive'daki dosya durur |
| `list` | Bağlı dosyalar ve durumları |
| `sync` | Tek seferlik eşitleme |
| `watch` | Sürekli izleme |

## Nasıl çalışır

- Editörler kaydederken çoğu zaman geçici dosya yazıp yeniden adlandırır; bu yüzden dosyanın **üst klasörü** izlenir. Değişiklikten ~2 sn sonra,
  boyut/değişme zamanı 1 sn sabit kalınca SHA-256 hesaplanır; son eşitlenenle aynıysa gönderilmez.
- Olaylar kaçarsa diye her 60 sn'de bir tam tarama yapılır; ayrıca çalışırken eklenen `link`/`unlink` değişiklikleri o taramada alınır.
- Ağ hatası, 429 ve 5xx'te 1, 2, 4 … en çok 60 sn aralıkla yeniden denenir; izleyici hatada kapanmaz.
- Yerel dosya silinirse/bulunamazsa bağlantı korunur, Cdrive'daki dosyaya dokunulmaz.

## Çakışma davranışı

Her gönderimde istemci son bildiği sürüm kimliğini (`expectedVersionId`) yollar. Dosya Cdrive'da (web, başka kişi) bu arada değiştiyse sunucu
**409** döner ve hiçbir şey yazılmaz. İstemci bu durumda yerel içeriği aynı klasörde `<ad> (çakışma YYYY-MM-DD SSdd).<uzantı>` adlı **yeni bir dosya**
olarak yükler, uyarı yazar ve bağlantıyı *çakışma* durumuna alır; çözülene kadar o dosya eşitlenmez. Çözmek için içerikleri karşılaştırıp
`link <yol> --file <dosyaId>` çalıştır (yerel dosya yeni sürüm olarak kazanır; Cdrive'daki eski içerik sürüm geçmişinde kalır) ya da `unlink` yap.

## Sınırlar

- Sürüm yüklemesi tek istekle yapılır: sunucuda `AGENT_MAX_UPLOAD_MB` (varsayılan 100 MB) ve istemcide 90 MB sınırı. Daha büyük bir dosyanın **ilk**
  bağlanması parçalı yüklemeyle yapılır, ama sonraki değişiklikleri eşitlenmez (parçalı sürüm yolu yok).
- Boş dosya gönderilmez. Dosya adı Cdrive'daki adla değişmez (yerelde yeniden adlandırmak Cdrive'da adı değiştirmez).
- Erişim anahtarının sahibinin dosyada **düzenleme** yetkisi olmalıdır; yalnız görüntüleme yetkisi 403 verir.
- Sürüm yüklemeleri `AI_UPLOAD` bildirimi üretmez (her kaydetmede bildirim yağmasın); denetim kaydı düşer (`<ajan> (eşitleme) — vN: ad`).

## Sunucu uçları (anahtarla)

- `GET /api/agent/files/{id}` → `{id, name, folderId, size, updatedAt, currentVersionId}` (VIEW)
- `POST /api/agent/files/{id}/version` (multipart: `file`, `expectedVersionId?`) → `201 {id, name, versionId, size, updatedAt}` · `409 {error, currentVersionId}`
- `POST /api/agent/upload` ve parçalı `…/uploads/{id}/complete` yanıtlarına `versionId` eklendi.

## Masaüstü uygulaması (oturum çerezi)

Windows masaüstü uygulaması (WebView2) erişim anahtarı yerine kullanıcının **oturum çerezleriyle** (`cdrive_*`) eşitler; aynı mantık (yetki, politika,
kota, sürüm zinciri, kilit altında çakışma denetimi, denetim kaydı `Masaüstü eşitleme — vN: ad`) paylaşılır.

- `GET /api/files/{id}/sync` → `200 {id, name, folderId, size, updatedAt, currentVersionId}` (VIEW; yok/çöpte/erişimsiz → 404)
- `POST /api/files/{id}/sync` (multipart: `file`, `expectedVersionId?`) → `201 {id, name, versionId, size, updatedAt}`
  - 404 erişimsiz/yok/çöpte · 403 yalnız görüntüleme · 400 boş/`file` yok · 413 çok büyük (200 MB; ayrıca yönetici dosya boyutu politikası) ·
    411 `Content-Length` yok · 409 `{error, currentVersionId}` sürüm uyuşmazlığı (hiçbir şey yazılmaz) · 401 oturum yok.
- Gerekli başlıklar: `Cookie: cdrive_session=…` (oturum çerezleri) ve çok parçalı gövde için `Content-Type: multipart/form-data; boundary=…` ile `Content-Length`.
  CSRF/Origin denetimi yoktur (çerez `SameSite=Lax`); `POST /api/files` ile aynı biçimde yalnız çerez yeterlidir. Hız sınırı: kullanıcı başına dakikada 300 yükleme.
- Bildirim (`AI_UPLOAD`) üretilmez.
