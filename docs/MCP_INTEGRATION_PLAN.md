# MCP entegrasyonu: uygulama planı

**Durum:** öneri (henüz kod yok). **Tarih:** 2026-12-01.
**Hedef:** Claude Code (veya başka bir MCP istemcisi) Kinetiq'e bağlanıp makinenin durumunu okuyabilsin, doğal dilde tarif edilen basit işler için G-code üretebilsin, bunu Kinetiq'in mevcut güvenlik kontrollerinden geçirip UI'a **hazır ama başlatılmamış** bir iş olarak yükleyebilsin.

Örnek hedef cümle:

> "Şu an tablada sağ alttan sol üste kadar 30×40 cm MDF var. Buna eşit aralıklarla (10 mm) 5 mm delik aç."

---

## 1. Temel karar: Claude önerir, insan başlatır

Kinetiq'te seri porta giden her şey güvenlik açısından önemli (CLAUDE.md). Bir LLM'in makineyi doğrudan hareket ettirmesi ise yeni ve öngörülmesi zor bir risk. Bu yüzden planın omurgası şu kural:

| Katman | Örnek | MCP yapabilir mi? |
|---|---|---|
| **0. Okuma** | durum, konum, homed, travel limitleri, iş ilerlemesi, konsol | Evet |
| **1. Üretme / doğrulama** | delik deseni G-code'u üret, fit kontrolü, süre tahmini | Evet (makineye hiçbir şey gitmez) |
| **2. Sahneleme** | işi kütüphaneye kaydet + `gcode:load` ile UI'a yükle | Evet, yalnızca makine boştayken; Start'a **insan** basar |
| **3. Güvenli yönde müdahale** | Pause (feedhold), Stop | Evet (hareketi azaltan yön) |
| **4. Hareket başlatma** | Start, Resume, jog, Home, sıfır ayarlama, probe | **Hayır** (v1). Faz 4'te, UI'da tıklanarak onaylanan istek olarak, ayrıca karar verilirse |

Bunun pratik avantajı: Start düğmesi UI'da kaldığı sürece mevcut kapı (`derive.ts` → `jobView().start` → `programFitView`) MCP ile yüklenen işler için de **değişmeden** çalışır. Homed değilse veya program travel limitlerine sığmıyorsa Start zaten kapalı olur. MCP yeni bir hareket yolu açmaz; sadece programın kaynağını değiştirir.

Kinetiq'in Hold ve Reset'i yazılım komutudur, donanım e-stop'un yerini tutmaz. Bu, MCP için de aynen geçerli ve dokümanda tekrar yazılacak.

---

## 2. Mimari

### 2.1 MCP sunucusu nerede çalışacak?

**Öneri: Kinetiq sürecinin içinde, Streamable HTTP endpoint'i olarak (`/api/kinetiq/mcp`).**

```
Claude Code ──HTTP (Bearer token, loopback)──▶ server.ts
                                                 ├─ /api/kinetiq/session, jobs, macros, machine-config  (mevcut)
                                                 ├─ /api/kinetiq/mcp  ──▶ src/server/mcp/  (YENİ)
                                                 │                          ├─ McpServer + araçlar
                                                 │                          ├─ MachineObserver (sahte "socket")
                                                 │                          └─ controller.command(...)
                                                 ├─ /socket.io/*  ──▶ SocketEngine ──▶ GrblController ──▶ seri port
                                                 └─ Next.js (UI)
```

Neden ayrı bir stdio süreci (UI gibi Socket.IO ile bağlanan bir köprü) değil:

- **Tek motor, tek port tutamacı** kuralı korunur. MCP, `GrblController`'ı aynı süreçte, aynı `command()` tablosu üzerinden kullanır. Ayrı bir süreç ikinci bir Socket.IO istemcisi olurdu; bunda da `client.ts`'deki sıralama mantığını (yükleme, stop dizisi vb.) kopyalamak gerekirdi.
- **Fit kontrolü ve `TravelGuard` sunucu tarafında** zaten var ya da saf modüllerde (`src/lib/machine/travel.ts`, `src/lib/gcode/toolpath.ts`; ikisi de import'suz, saf). Sunucu `src/lib`'i import edebilir (yasak olan tersi).
- UI hiçbir şey fark etmeden canlı kalır: MCP `gcode:load` yaptığında controller bunu bağlı tüm socket'lere yayınlar ve 3D görünüm programı hemen çizer. Kural korunur: UI iyimser durum tutmaz, sadece backend'in yayınladığını gösterir.

**Kısıt:** Claude Code, Kinetiq ile aynı makinede (veya aynı loopback'te) çalışmalı. Bulut oturumlarından 127.0.0.1'e erişilemez; tünel açmak bilinçli olarak desteklenmeyecek.

### 2.2 Yeni modüller

```
src/server/mcp/
  index.ts            handleMcp(req, res, settings, store): auth + transport + McpServer
  auth.ts             MCP token doğrulama (loopback Host + Origin + Bearer)
  observer.ts         MachineObserver: açık controller'a ControllerSocket olarak bağlanır,
                      son durumu + konsol halka tamponunu tutar
  machine.ts          facade: tek açık controller'ı bul, durum özetleri, refusal kuralları
  tools/
    status.ts         katman 0 araçları
    cam.ts            katman 1: generate_drill_grid, validate_gcode, estimate
    jobs.ts           katman 2–3: stage_job, unload, pause_job, stop_job
  prompts.ts          "cnc-job-planning" prompt'u (aşağıda §5)
src/lib/cam/          (saf, bağımlılıksız; ileride UI'daki bir "Drill grid" widget'ı da kullanabilir)
  drillGrid.ts        delik deseni → G-code
  lint.ts             MCP'den gelen G-code için ek kurallar
src/lib/machine/
  fit.ts              programFitView'in saf çekirdeği (MachineState'ten bağımsız), UI ve sunucu ortak
```

`server.ts`'e tek bir route eklenir (diğer `/api/kinetiq/*` handler'ları gibi). İçe aktarma sınırı (src/app, src/components ve src/lib, src/server'ı import edemez) aynen korunur.

### 2.3 Bağımlılıklar

- `@modelcontextprotocol/sdk` (exact pin) ve onun peer dependency'si `zod`.
- Kullanılacak API'ler: `McpServer.registerTool(...)` (zod input şemaları, `readOnlyHint` / `destructiveHint` annotation'ları), `StreamableHTTPServerTransport.handleRequest(req, res, body)`. Express gerekmez; düz `http.IncomingMessage` ile çalışır.
- v1'de **stateless** mod yeterli (`sessionIdGenerator: undefined`); izleme/abonelik (resource subscriptions) gerekirse sonradan stateful'a geçilir.
- Test aracı eklenmez (proje politikası). Elle deneme için MCP Inspector `npx` ile çalıştırılır, bağımlılık olarak eklenmez.

### 2.4 Durumu okumak: MachineObserver

`GrblController.addConnection(socket)` sadece `{ id, emit }` bekliyor (`ControllerSocket`) ve bağlanınca tüm durumu yeniden oynatıyor (`serialport:open`, `controller:settings`, `controller:state`, `sender:status`, `gcode:load`, `workflow:state`, `machine:limits`). Observer bu arayüzü uygular:

- `store` üzerinde `controllers[port]` değişince açılan controller'a bağlanır, kapanınca çıkar.
- `controller:state`, `sender:status`, `workflow:state`, `machine:limits`, `feeder:status` için en son değeri tutar.
- `serialport:read` / `serialport:write` için 500 satırlık bir halka tampon tutar (`get_console` aracı için).
- Controller'ın kodu değişmez. Doğrulanacak tek nokta: sahte socket'in `sockets` listesinde görünmesinin, "kaç istemci bağlı" mantığına bir yan etkisi olmaması (ör. son socket ayrılınca port kapatma davranışı). Varsa observer `sockets` sayımından hariç tutulur.

### 2.5 Kimlik doğrulama ve yüzey sertleştirme

Yerel HTTP üzerindeki MCP sunucuları DNS rebinding ve tarayıcıdan CSRF için klasik bir hedef. Bu yüzden:

1. **Varsayılan kapalı:** `KINETIQ_MCP=off|read|stage`, varsayılan `off`. `read` = katman 0–1, `stage` = katman 0–3.
2. **Loopback Host** (`isLoopbackHost`, mevcut) ve `Origin` başlığı varsa reddet (tarayıcı istekleri). SDK'nın `allowedHosts` / DNS-rebinding korumasına da aynı liste verilir.
3. **Uzun ömürlü ayrı MCP token'ı.** UI'ın kısa ömürlü session JWT'si kullanılmaz. `npm run mcp:token` rastgele bir token üretir, rc dosyasına sadece **sha256 hash'ini** yazar (`kinetiq.mcp.tokenHash`) ve kopyalanacak komutu basar:
   ```bash
   claude mcp add --transport http kinetiq http://127.0.0.1:8000/api/kinetiq/mcp \
     --header "Authorization: Bearer <token>"
   ```
   Yeniden çalıştırmak token'ı döndürür (eskisi geçersiz olur). Sunucu, hash'i her istekte rc'den okur; çalışan sunucunun rc değişikliğini görüp görmediği uygulamada doğrulanacak.
4. **Boyut ve sayı sınırları:** istek gövdesi ≤ 2 MB, üretilen program ≤ 200 000 satır, desen ≤ 5 000 delik.
5. **Denetim izi:** her araç çağrısı `logger('mcp')` ile loglanır. Makineyi etkileyen her çağrı (stage, pause, stop) ayrıca konsola `[MSG:INFO: Kinetiq MCP: …]` satırı olarak düşer (`macro:run`'ın yaptığı gibi `controller.emit('serialport:read', …)`). Böylece kullanıcı UI'da Claude'un ne yaptığını görür.
6. Claude Code tarafında öneri: okuma araçları izinli listeye eklenebilir; `stage_job`, `pause_job` ve `stop_job` her seferinde onay istemeli (`mcp__kinetiq__stage_job` için `ask`).

---

## 3. Araçlar (MCP tools)

### Katman 0: okuma (`readOnlyHint: true`)

| Araç | Döndürdüğü |
|---|---|
| `get_machine_status` | bağlantı/port, `activeState`, workflow, alarm kodu, MPos/WPos (mm), aktif WCS + WCO, birim, spindle/feed, override'lar, homed eksenler |
| `get_machine_geometry` | Makinenin yönünü **insan diliyle** anlatır: "Home sağ alt köşe = makine X0 Y0. X sola doğru negatif, Y yukarı doğru pozitif. İzin verilen alan X −198…0, Y 0…198 mm (ölçülmüş/varsayılan). Z limitsiz, home yok." Ayrıca `$110/$111/$112` max hızlar, `$30` max devir, spindle tipi |
| `get_job` | yüklü programın adı, satır sayısı, sınırları (work koordinatında), fit durumu, gönderilen/toplam satır, geçen/kalan süre |
| `get_console` | son N konsol satırı (gönderilen/okunan), filtreli (`error:`, `ALARM:`, `MSG`) |
| `list_jobs`, `list_macros` | mevcut HTTP API'lerin içeriği (makro **çalıştırma** yok) |

Aynı bilgiler MCP **resource** olarak da açılır (`kinetiq://machine/status`, `kinetiq://machine/geometry`, `kinetiq://job/current`). Böylece istemci bunları bağlama eklemek için araç çağırmak zorunda kalmaz.

### Katman 1: üretme ve doğrulama (makineye hiçbir şey gitmez)

**`generate_drill_grid`**: saf `src/lib/cam/drillGrid.ts` fonksiyonunu çağırır.

Girdiler (zod şeması, birim her zaman mm):

| Alan | Açıklama |
|---|---|
| `stock: { width, height, thickness }` | X ve Y boyutu, kalınlık |
| `origin_corner` | `bottom-right` \| `bottom-left` \| `top-right` \| `top-left` \| `center`: work X0 Y0'ın stok üzerinde nerede olduğu |
| `margin` veya `margin_x / margin_y` | kenardan ilk delik merkezine mesafe |
| `pitch` \| `pitch_x / pitch_y` \| `count_x / count_y` | **merkezden merkeze** aralık ya da adet |
| `spacing_mode` | `center_to_center` (varsayılan) \| `edge_gap` (delikler arası boşluk) |
| `hole_diameter`, `tool_diameter` | eşitse dalarak delme (peck), delik büyükse helisel interpolasyon |
| `depth`, `through`, `breakthrough` | derinlik; boydan boya ise kalınlık + taşma (spoilboard uyarısı) |
| `peck_depth`, `safe_z`, `retract_z` | |
| `plunge_feed`, `feed`, `spindle_rpm`, `spindle_dwell_s` | `$110–$112` ve `$30` ile sınırlanır |
| `order` | `serpentine` (varsayılan, boş yol kısa) \| `rows` |
| `keepout: [{xMin,xMax,yMin,yMax}]` | kelepçe ve vida bölgeleri: içine düşen delikler atlanır |

Çıktı: `{ gcode, stats: { holes, rows, cols, skipped }, bounds, fit, lint, estimate }`. G-code araç cevabına gömülmez (çok büyük olabilir); bir `draft_id` ile sunucu belleğinde 30 dakika tutulur. Cevapta ilk ~40 satır ve özet döner.

Üretilen G-code kuralları:

- Başlık yorumları: parametreler, delik sayısı, `Generated by Kinetiq MCP`.
- `G21 G90 G17 G94 G54`, ilk hareketten önce `G0 Z<safe>`; `M3 S<rpm>` + `G4 P<dwell>`; sonda `G0 Z<safe>`, `M5`, `M30` **yok** (Kinetiq kendi `%wait` satırını ekliyor; `M30`'un Sender'daki etkisi uygulamada kontrol edilecek, gerekirse eklenmez).
- **Canned cycle yok** (`G81–G83`): GRBL/FluidNC desteklemiyor, `toolpath.ts` de çizmez. Peck, açık `G0` / `G1` satırlarına açılır.
- `G28/G30/G53/G92/G10`, `$` komutları, `%` satırları ve `[expr]` **hiç üretilmez**.

**`validate_gcode`**: verilen G-code'u (veya `draft_id`) kontrol eder:

1. **Fit:** `parseToolpath` + `checkFit` sunucu tarafında, `TravelGuard`'ın envelope'u, homed durumu, GrblRunner'dan gelen WCO, WCS ve MPos ile. Bunun için `programFitView`'in çekirdeği `src/lib/machine/fit.ts`'e taşınır (`MachineState` yerine düz değerler alır). UI aynı fonksiyonu çağırmaya devam eder. Böylece **tek kural, iki kullanıcı** olur.
2. **MCP lint'i** (`src/lib/cam/lint.ts`): `G21` zorunlu; yasak kodlar (yukarıdaki liste + `M0/M1/M6` + `%`/`[`/`$` satırları; bunlar backend'in expression sandbox'ına veya sistem komutlarına gider); feed ≤ `$110–$112` ve devir ≤ `$30`; spindle açılmadan `Z<0`'a kesme hareketi yok; Z en derin nokta ≥ `-(thickness + breakthrough)`; satır/boyut limitleri.
3. **Süre:** `src/lib/gcode/estimate.ts` (`buildTimeModel` + `motionLimits`, saf) ile tahmin.

Sonuç `{ ok, blocks: string[], warnings: string[], fit, estimate }` döner. `blocks` boş değilse katman 2 reddeder.

### Katman 2: sahneleme (`destructiveHint: false`, ama onay istenmeli)

**`stage_job({ draft_id | gcode, name })`**:

1. `KINETIQ_MCP=stage` değilse reddet.
2. Refusal kuralları (`macroRunRefusal` mantığıyla aynı aile): port açık; workflow `idle`; exclusive/settings işlemi yok; Feeder boş; makine Idle **veya** Alarm (yüklemek hareket etmez, ama başka bir program koşuyorsa asla).
3. `validate_gcode` yeniden çalışır; `blocks` varsa reddet (homed değilse uyarı verir ama yüklemeye izin verir, çünkü Start zaten kapalı kalır).
4. Programı iş kütüphanesine kaydet (`jobs.ts` iç fonksiyonu; isim `Claude – <name>`).
5. `controller.command('gcode:load', name, gcode, { source: 'mcp', draftId })`. UI bunu `gcode:load` yayınıyla alır.
6. Konsola: `[MSG:INFO: Kinetiq MCP: loaded "Claude – MDF 30x40 drill" (1131 holes, ~3 h). Check the work zero, then press Start.]`
7. Cevap olarak insan için bir **kontrol listesi** döner (§4 adım 6).

Mevcut bir program varsa üzerine yazmadan önce reddeder; `replace: true` verilirse önce `gcode:unload` yapar (yine sadece idle'da).

### Katman 3: güvenli yönde müdahale

| Araç | Ne yapar |
|---|---|
| `pause_job` | `gcode:pause` (feedhold). Her zaman izinli |
| `stop_job` | UI'daki stop dizisi (`client.ts stopJob()`: pause → Hold:0 → `gcode:stop {force:true}` → soft reset). Bu dizi bugün client'ta; sunucuya taşınması (`commands.ts`'e `job:stop` gibi) ayrı bir adımdır. O zamana kadar sadece `pause_job` sunulur |
| `unload_job` | sadece idle'da `gcode:unload` |

`resume`, `start`, jog, `homing`, `unlock`, sıfır ayarı, probe, `macro:run` ve ham `gcode` komutu **v1'de yok**.

### Faz 4 (opsiyonel, ayrıca karar): onaylı hareket istekleri

`request_action({ kind: 'start_job' | 'home' | 'set_work_zero' | 'probe_z' | 'jog', ... })` UI'da bir modal açar (yeni socket event'leri `mcp:request` / `mcp:respond`; `src/server/protocol.ts` ile `src/lib/cnc/protocol.ts` senkron güncellenir). Modal isteği, gerekçeyi ve fit sonucunu gösterir; **Approve** tıklanmadan hiçbir şey yazılmaz. İstek 60 sn'de düşer ve otomatik onay yoktur. Onay sonrası komutu yine UI'ın mevcut kodu verir (ör. Start → `jobView().start` kapısı → `client.emit`). Böylece gating `derive.ts`'te kalır.

---

## 4. Örnek senaryo: "30×40 cm MDF, 10 mm aralıkla 5 mm delik"

### 4.1 Cümledeki belirsizlikler: Claude önce bunları sormalı

| Belirsizlik | Neden önemli | Varsayılan öneri |
|---|---|---|
| 30 cm hangi eksen? | Sağ alt → sol üst: X sola, Y yukarı. 30 = X (genişlik), 40 = Y kabul edilir; Claude teyit eder | X=300, Y=400 |
| "10 mm aralık" merkezden merkeze mi, delikler arası boşluk mu? | 5 mm delikte boşluk 10 ise pitch 15 olur | merkezden merkeze 10 |
| Kenar payı | Kenara 5 mm'den yakın delik MDF'yi patlatır | 10 mm |
| MDF kalınlığı, boydan boya mı? | Derinlik; altında spoilboard var mı? | sorulmalı (ör. 18 mm, +0.5 taşma) |
| Uç: 5 mm matkap mı, daha küçük freze mi? | Eşitse peck, değilse helisel | sorulmalı |
| Kelepçeler nerede? | Delik deseni kelepçeye çarpmamalı → `keepout` | sorulmalı |
| Work sıfırı nerede? | Desen work koordinatında üretilir | X0 Y0 = MDF'nin sağ alt köşesi, Z0 = üst yüzey (Probe Z ile) |

### 4.2 Akış

1. **Claude → `get_machine_geometry`, `get_machine_status`**: yönü, homed durumunu, travel'ı ve WCO'yu öğrenir.
2. **Sığma kontrolü, daha üretmeden.** Varsayılan travel 200×200 mm (izinli alan X −198…0, Y 0…198). **300×400 mm stok bu makineye sığmıyor.** Claude bunu açıkça söylemeli ve seçenek sunmalı:
   - travel ölçülmemişse önce Work area → Measure X/Y (`TRAVEL_LIMITS.md`),
   - deseni erişilebilir alanla sınırla (ör. 19×19 delik = 190×190 mm),
   - ya da stoğu kaydırıp parça parça (tile) delme: aynı desen, farklı `margin` / ofsetlerle birden çok iş.
   Bu, sunucu tarafı fit kontrolünün neden şart olduğunun iyi bir örneği: LLM'in "olur" demesi yetmez, makinenin gerçek sınırları cevap verir.
3. **Claude kullanıcıya §4.1'deki soruları sorar** (tek mesajda, varsayılanlarla).
4. **`generate_drill_grid`** (travel yeterli varsayımıyla):
   ```json
   { "stock": { "width": 300, "height": 400, "thickness": 18 },
     "origin_corner": "bottom-right", "margin": 10, "pitch": 10,
     "hole_diameter": 5, "tool_diameter": 5, "through": true, "breakthrough": 0.5,
     "peck_depth": 3, "safe_z": 5, "retract_z": 1,
     "plunge_feed": 200, "feed": 1000, "spindle_rpm": 12000, "order": "serpentine" }
   ```
   Work sıfırı sağ altta olduğu için delik merkezleri X = −10, −20, …, −290 (29 sütun) ve Y = 10, 20, …, 390 (39 satır): **1131 delik**. Süre `estimate.ts` ile hesaplanır; peck başına dalış/geri çekilme ile kaba hesap birkaç saat mertebesinde. Claude bunu söyler, gerekirse pitch'i büyütmeyi önerir.

   Üretilen programın başı:
   ```gcode
   ; Kinetiq MCP drill grid: 300x400x18 MDF, origin bottom-right
   ; 29 x 39 = 1131 holes, D5, pitch 10 c-c, margin 10, through +0.5
   G21 G90 G17 G94 G54
   G0 Z5
   M3 S12000
   G4 P2
   G0 X-10 Y10
   G0 Z1
   G1 Z-3 F200
   G0 Z1
   G0 Z-2.5
   G1 Z-6 F200
   G0 Z1
   ...
   G1 Z-18.5 F200
   G0 Z5
   G0 X-20 Y10
   ...
   ```
5. **`validate_gcode`**: fit (WCO ile makine koordinatına çevrilerek), lint ve süre. Sığmıyorsa `blocks` örneği: `Does not fit in the travel limits: X− by 102.0 mm, Y+ by 202.0 mm`.
6. **`stage_job`** (Claude Code onay sorar): program UI'da görünür ve 3D görünümde delik noktaları çizilir. Claude kullanıcıya kontrol listesini verir:
   - work X0 Y0 MDF'nin sağ alt köşesinde mi? (Position widget'ında WPos'u kontrol edin)
   - Z0 üst yüzeyde mi? (Probe Z ile ayarlayın)
   - boydan boya delikler için altta spoilboard var mı?
   - kelepçeler desenin dışında mı? (3D görünümde)
   - spindle/uç doğru mu, toz emme açık mı?
   - **Start'a siz basın**; Pause/Stop UI'da ve gerekirse Claude'dan.
7. İş sürerken kullanıcı "ne kadar kaldı?" diye sorarsa Claude `get_job` ile cevaplar; `error:`/`ALARM:` görürse `get_console` ile açıklar.

---

## 5. Claude'un davranışını yönlendirme

- **MCP prompt** `cnc-job-planning` (ve aynı içerik `get_machine_geometry` açıklamasında): "Her zaman önce geometry ve status oku. Yönü (sağ alt home, X−, Y+) insan diline çevir. Belirsiz ölçüleri sor. Stok sınırlarını travel ile karşılaştır. Asla ham G-code ile hareket önerme; `generate_*` + `validate_gcode` + `stage_job` kullan. Start'ı kullanıcıya bırak."
- Araç açıklamaları kısa, kesin ve birimli olmalı (her alan "mm", "mm/min", "rpm").
- İleride: `generate_pocket`, `generate_facing` (yüzey düzleme), `generate_profile_rect`. Aynı `src/lib/cam/` deseniyle, her biri saf fonksiyon + aynı validate/stage yolu.

---

## 6. Uygulama fazları

Her faz ayrı PR olur, Conventional Commits kurallarına uyar (`feat(mcp): …`) ve ilgili dokümanlar aynı PR'da güncellenir.

### Faz 1: iskelet ve okuma (katman 0)
- [ ] `@modelcontextprotocol/sdk`, `zod` ekle (exact pin). `tsconfig.server.json` kapsamı kontrol.
- [ ] `src/server/mcp/{index,auth,observer,machine}.ts`; `server.ts`'e `/api/kinetiq/mcp` route'u; `KINETIQ_MCP` env.
- [ ] `scripts/mcp-token.mjs` + `npm run mcp:token`.
- [ ] Araçlar: `get_machine_status`, `get_machine_geometry`, `get_job`, `get_console`, `list_jobs`, `list_macros`; resources.
- [ ] Doküman: yeni `docs/MCP.md` (kurulum, `claude mcp add`, güvenlik modeli), `API_REFERENCE.md` yeni bölüm, `ARCHITECTURE.md` §4/§5, `SECURITY.md` (yeni saldırı yüzeyi), `CLAUDE.md` (yeni dizin + env), README.

### Faz 2: CAM ve doğrulama (katman 1)
- [ ] `src/lib/machine/fit.ts`: `programFitView` çekirdeğini taşı; UI davranışı birebir aynı kalmalı.
- [ ] `src/lib/cam/drillGrid.ts`, `src/lib/cam/lint.ts`.
- [ ] Araçlar: `generate_drill_grid`, `validate_gcode`; draft deposu (bellekte, TTL 30 dk).

### Faz 3: sahneleme ve güvenli müdahale (katman 2–3)
- [ ] `stage_job`, `unload_job`, `pause_job`; refusal kuralları; konsol denetim satırları.
- [ ] UI: Job widget'ında programın kaynağı `mcp` ise küçük bir "Loaded by Claude" etiketi (ikon + etiket, §9 kuralı; animasyon yok). `gcode:load` context'i zaten client'a geliyor.
- [ ] (Opsiyonel) Stop dizisini sunucuya taşı → `stop_job`.

### Faz 4 (ayrı karar): onaylı hareket istekleri
- [ ] `mcp:request` / `mcp:respond` protokolü, onay modalı (Radix Dialog), zaman aşımı.

---

## 7. Doğrulama (test paketi yok, proje politikası)

- **Fake controller ile uçtan uca:** `npm run fake-controller` + `npm run dev:fake`, `KINETIQ_MCP=stage`, Claude Code'u `claude mcp add` ile bağla, örnek senaryoyu baştan sona oyna; 3D görünümde deseni ve fit uyarılarını gözle.
- **Protokol senaryoları:** `record.mts`'e `11-mcp-stage` senaryosu eklenir. MCP'ye HTTP üzerinden `generate_drill_grid` → `stage_job` çağırır ve seri trace'in **sahnelemede port'a hiçbir şey yazılmadığını** (sadece poll'lar) baseline'a sabitler. Ardından sürücü UI gibi `gcode:start` verir ve programın satır satır aynen gittiğini kaydeder. Mevcut senaryoların baseline'ı **değişmemeli** (`MCP=off` varsayılan).
- **Fit çekirdeği taşıması** (Faz 2) için: aynı fixture programlarla UI'daki Job widget mesajlarının öncesi/sonrası aynı olmalı. `10-travel-limits` senaryosu tekrar kaydedilip karşılaştırılır.
- `npm run typecheck` (iki tsconfig).
- Güvenlik elle kontrol: yanlış/eksik token → 401, loopback olmayan Host → 403, `Origin` başlıklı istek → 403, `KINETIQ_MCP=read` iken `stage_job` → reddedildi, iş koşarken `stage_job` → reddedildi, `%`/`$`/`[`/`G28` içeren G-code → `blocks`.
- Donanım oturumu: ilk gerçek deneme spindle'sız (uç takılı değil), Z yüksekte, küçük bir desenle (3×3). Log `docs/hardware/`'a.

---

## 8. Riskler ve açık sorular

1. **Faz 4 istenecek mi?** Öneri: hayır, en azından birkaç ay sahneleme ile kullanıldıktan sonra karar verilsin.
2. **Gerçek travel nedir?** Varsayılan 200×200 ile 30×40 cm stok sığmıyor. Travel ölçüldü mü? FluidNC config'inde X `(-1000, 0)` görünüyor ama Kinetiq'in envelope'u rc'deki `kinetiq.travel` değerini kullanıyor.
3. **Spindle:** PWM spindle (`M3 S…`) var. Router elle mi açılıyor, yoksa `M3` gerçekten çalıştırıyor mu? Elle açılıyorsa generator `M3` yerine bir `M0` "spindle'ı açın" duraklaması mı koymalı? (`M0` bugün MCP lint'inde yasak; bu karar lint'i etkiler.)
4. **`M30` / program sonu:** Kinetiq'in eklediği `%wait` ile etkileşimi kontrol edilecek.
5. **Observer yan etkisi:** sahte socket'in controller'ın socket sayımına etkisi (§2.4).
6. **LLM hataları:** yön/işaret karışıklığı (X negatif) en olası hata. Bu yüzden koordinat dönüşümü LLM'e değil `drillGrid.ts`'e (`origin_corner`) bırakılır; LLM sadece niyeti parametreye çevirir, sayıları ve sınırları kod hesaplar.
