# FLOP 代理腳本

用同一個測試錢包，在本機完成：建立錢包、向官方水龍頭領測試 FLOP、註冊閘道、只發一次推論、查詢結算狀態。這樣就不必每次請助理逐步代跑，也比較省 token。

這個腳本**不是挖礦程式**。官方可跑的礦工路徑目前是 Linux + NVIDIA + Docker + `miner-vllm-toploc`，[Mac mini M4 不能當官方礦工](https://docs.flop.network/docs/run-miner)。本腳本只做代理端的領幣、註冊與推論。

內建官方 **Devnet** 與 **Testnet** 端點（來源見下方「測試網」一節），用 `--network devnet|testnet` 切換，預設 devnet。Mainnet 尚未發行，網址不會猜測。

## 前置需求

- Node.js **22 或更新**（官方 `@flop-labs/cli` 的下限）
- 能連到官方端點：`https://faucet.flop.network`、`https://api.flop.network`、`https://rpc.devnet.flop.network`、`https://explorer.devnet.flop.network`
- 不需要 NVIDIA GPU，也不需要瀏覽器登入或驗證碼（匿名 25 FLOP 這條是 HTTP API）

建議版本：腳本依賴 `@flop-labs/cli` **0.10.3 或更新**（官方要求測試網至少 0.8.3；0.10.x 才有測試網簽名領水與目前 runtime 1014040）。較舊的版本無法對應後來的 runtime。

## 安裝

把 `flop-agent.zip` 解壓後，在該目錄安裝依賴。

### macOS（包含 Mac mini M4）

1. 安裝 Node 22 或更新。若使用 Homebrew：

   ```bash
   brew install node@22
   ```

   或到 [https://nodejs.org/](https://nodejs.org/) 下載官方安裝包（Apple Silicon 請用 ARM 版）。

2. 確認版本：

   ```bash
   node -v   # 應為 v22 或更高
   ```

3. 解壓並安裝：

   ```bash
   unzip flop-agent.zip -d ~/flop-agent
   cd ~/flop-agent
   npm install
   chmod +x flop_agent.sh flop-agent.mjs
   ```

### Linux

```bash
# Debian/Ubuntu 示例：請自行安裝 Node 22+
node -v
unzip flop-agent.zip -d ~/flop-agent
cd ~/flop-agent
npm install
chmod +x flop_agent.sh flop-agent.mjs
```

## 測試網（Testnet，2026-11-28 更新）

測試網端點全部取自官方文件（[Testnet 說明](https://docs.flop.network/docs/network-testnet)、[官方連結](https://docs.flop.network/docs/official-links)、[llms.txt](https://flop.network/llms.txt)），腳本內建：

| 項目 | 網址 |
| --- | --- |
| 鏈 ID / RPC | `flop_testnet`、`https://testnet.flop.network`（WebSocket：`wss://testnet.flop.network`） |
| 創世區塊雜湊 | `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` |
| 水龍頭 | `https://faucet.flop.network`（簽名領取 `POST /v1/testnet/agent-claims`） |
| 推論閘道 | `https://gateway.testnet.flop.network` |
| 瀏覽器 | `https://testnet.flopscan.io` |

用法：

```bash
./flop_agent.sh --dir ~/flop-testnet-wallet --network testnet wallet create   # 或重用既有 keystore
./flop_agent.sh --dir ~/flop-testnet-wallet --network testnet fund            # 簽名領 10 FLOP
./flop_agent.sh --dir ~/flop-testnet-wallet --network testnet status
```

重點：

- **領水**：測試網每個錢包每滾動 24 小時 10 FLOP，由 CLI（0.10.x）本機簽名後送出。全站每日額度很搶手，常回 429 `daily_cap`（沒有扣款），腳本會依伺服器的 retry-after 等候，最多 `FAUCET_MAX_ATTEMPTS`（預設 6）次，不會密集重試。CLI 逾時時結果不明：腳本會保留 nonce，之後用**同一個 nonce** 對帳，水龍頭保證同一 nonce 不會付兩次。
- **推論目前做不到**：截至 2026-11-28，測試網閘道沒有開放錢包註冊（`/v1/enroll/wallet/challenge` 回 404），未帶 API key 的請求回 402 `payment_required`（"Direct public payment-proof settlement is not enabled. Use a funded FLOP API key."）。因此 `enroll`／`infer` 在測試網會停下並說明原因。官方 CLI 的 `flop agent credential` 會**另外建立並領水第二個錢包**，所以本腳本不使用它。
- **是否計分**：測試網目前是「未計分開放期」。官方說憑證（voucher）從未來某次升級公告的最終確認區塊才開始算，之前的活動不計分也不補算；領到的測試 FLOP 沒有價值、也不算空投額度。
- Devnet 的活動不會帶到測試網，測試網也可能重置。

## 錢包目錄

請用一個**專用目錄**放測試錢包，例如 `~/flop-devnet-wallet`。一次流程只使用一個錢包；目錄裡若已有 `wallet.keystore.json`，`wallet create` 與 `all` 都不會再另建。

密鑰只會寫成權限 `600` 的本機檔，**不會印到終端機**：

- `wallet.keystore.json` — 加密的 sr25519 keystore
- `.keystore-password` — keystore 密碼
- `gateway-key` — 閘道 bearer（註冊成功後才有）

請自行備份這個目錄，也千萬不要把上述檔案傳到聊天、Git 或雲端相簿。

## 指令

在腳本目錄下執行。務必加上 `--dir`。

```bash
# 查看說明
./flop_agent.sh help

# 新建測試錢包（SS58 前綴 42）。若目錄已有錢包會拒絕另建
./flop_agent.sh --dir ~/flop-devnet-wallet wallet create

# 只顯示現有公開地址
./flop_agent.sh --dir ~/flop-devnet-wallet wallet

# 向官方匿名水龍頭領 25 FLOP。若餘額已滿 1 FLOP，不會重送（避免 24 小時冷卻）
./flop_agent.sh --dir ~/flop-devnet-wallet fund

# 先檢查閘道 /health，通過後才註冊。不會發推論
./flop_agent.sh --dir ~/flop-devnet-wallet enroll

# 恰好一次短推論，並等待收據結算（結果不明時先查收據，不會盲目重送）
./flop_agent.sh --dir ~/flop-devnet-wallet infer

# 查餘額、閘道健康、額度與最近收據
./flop_agent.sh --dir ~/flop-devnet-wallet status

# 按順序跑完：重用或建立錢包 → 領水 → 註冊 → 一次推論 → 狀態
# 暫時失敗會自動重試；確定無法進行的錯誤才會停止。不會改開新錢包。
./flop_agent.sh --dir ~/flop-devnet-wallet all
```

也可用 `node flop-agent.mjs` 代替 `./flop_agent.sh`。可選：

- `--network devnet`（預設）
- `--keystore /path/to/wallet.keystore.json` 重用既有 keystore
- `--prompt "你的一句話"` 自訂推論提示
- `--model <slug>` 僅在你確定與註冊模型相同時使用

每一步都會用**台北時間（UTC+8）**印出時間戳。凡是上鏈的項目，會盡量同時給出瀏覽器的**交易 URL** 與**區塊 URL**。閘道註冊本身不上鏈，腳本會明白寫出「沒有註冊交易」。

## 暫時失敗會自動重試

閘道健康檢查（例如 `/health` 回 503 `no_live_offers`）、水龍頭領水、閘道註冊，以及網路錯誤、逾時、HTTP 5xx、429，預設會**一直重試**直到成功，或你按下 Ctrl-C 乾淨結束。每次嘗試都會印出台北時間的日誌，並用指數退避（有抖動）；若回應帶有 `Retry-After`，會改等那個時間，即使比上限更長。

這些情況**不會**無腦重試：

- 400 / 401 / 403 這類確定的無效請求（`wallet_unfunded` 除外，那通常是閘道還沒看齊鏈，會繼續等）
- 水龍頭顯示已領過、或餘額已滿 1 FLOP：視為成功並跳過，不會再送申請
- 閘道顯示已註冊、或本機已有可用憑證：視為成功並跳過
- 水龍頭已達每日上限或仍在冷卻：若回覆有重置時間，會等到那時再試同一個錢包；若沒有重置時間，會停止並說明原因，不會密集重打
- **推論／付款**：請求一旦送出，若收據還在處理或結果不明，會先輪詢收據並核對鏈上 nonce／交易。只有在確認「未被接受」（等候期間沒有收據、nonce 未變、也沒有結算交易）時，才會用**同一個** Idempotency-Key 再送。不會另開新的付款，避免重複扣款。

相關環境變數（也可寫在 `config.example.env` 裡再匯入）：

```bash
export RETRY_MAX=0          # 最多重試次數；0 或不設 = 不限次數
export RETRY_BASE_MS=2000   # 起始等候（毫秒），之後指數退避
export RETRY_MAX_MS=60000   # 退避上限（毫秒）
export RETRY_JITTER=1       # 1 開啟隨機抖動，0 關閉
# export INFER_CONFIRM_MS=600000  # 推論已送出但沒收據時，要等多久才視為未被接受
# export RECEIPT_POLL_MS=15000    # 輪詢收據的間隔（毫秒）
```

## 測試網怎麼用（網址不要猜）

腳本不會內建測試網 URL。等官方宣布後，請只從這些頁面抄端點：

- [Official links](https://docs.flop.network/docs/official-links)
- [Testnet & Launch Timeline](https://docs.flop.network/docs/testnet-and-timeline)
- [flop.network/llms.txt](https://flop.network/llms.txt)
- [Agent integration](https://docs.flop.network/docs/agent-integration)

然後再執行，例如：

```bash
export FLOP_NETWORK=testnet
export FLOP_API_URL=        # 官方閘道 API，通常類似 …/v1
export FLOP_HEALTH_URL=     # 官方 /health；若與 API 同源可不填，腳本會嘗試推 health
export FLOP_FAUCET_URL=
export FLOP_RPC_HTTP=
export FLOP_EXPLORER_URL=
# 若官方瀏覽器路徑與 Devnet 不同，再改：
# export FLOP_EXPLORER_TX_PATH=/transactions
# export FLOP_EXPLORER_BLOCK_PATH=/blocks
# export FLOP_EXPLORER_ACCOUNT_PATH=/account

./flop_agent.sh --dir ~/flop-testnet-wallet --network testnet status
```

若選了 `testnet` 卻沒填上述變數，腳本會直接退出並指出要看哪些官方文件。Devnet 活動**沒有空投權重**；測試網計分要等官方實際開跑。詳見時間線文件。

也可參考 `config.example.env`。

## 錯誤代表什麼

| 情況 | 意思 | 建議 |
| --- | --- | --- |
| 閘道 `/health` 不是 `ok`，或 catalog 為 `no_live_offers` | 公開閘道不健康或沒有 live 模型／offer。`enroll`、`infer`、`all` 會一直等到健康檢查通過（或你按 Ctrl-C）。 | 可用 `status` 看目前狀態。腳本會用同一個錢包自動重試，不要另開新錢包。 |
| `wallet_enrollment_cap_reached`（常為 HTTP 503） | 新錢包註冊的共享 24 小時滾動名額已滿，不是午夜重置。腳本會自動等候重試。 | 繼續用同一個錢包等即可。另開錢包也會佔同一個名額。見 [Agent onboarding FAQ](https://docs.flop.network/docs/agent-onboarding)。 |
| `wallet_enrollment_unavailable` | 註冊服務故障，不是名額滿。腳本會自動重試。 | 繼續用同一個錢包等即可。 |
| `wallet_unfunded`（常為 HTTP 403） | 閘道認為已定案可用餘額低於門檻（預設 ≥ 1 FLOP）。 | 先 `fund` 與 `status`。若瀏覽器已顯示 25 FLOP 仍出現此錯，多半是閘道沒看齊鏈或 `/health` 不健康，不是你沒領到幣。 |
| 額度過期或用盡 | 公開錢包額度最長約 24 小時；重新註冊通常只換發 bearer，**不會**恢復已過期或用完的額度。 | 保留同一個錢包與紀錄。見 [issue #6](https://github.com/flop-labs/network/issues/6)。 |
| HTTP 429 | 頻率限制。腳本會遵守 `Retry-After` 後再試。 | 不要另開新錢包，也不要另外密集重試。 |
| HTTP 524 或請求逾時 | 多半是邊緣／閘道逾時，不代表鏈上一定沒入帳或收據一定失敗。 | 腳本會先查收據與鏈上 nonce，確認未被接受才用同一把 Idempotency-Key 再送。若收據已是 released（未扣款），改用新的 key，並遵守回應裡的 Retry-After（例如 Cloudflare 524 常要求等 120 秒）。**不要**另外再送一次付費推論。也可用 `status` 查。 |
| 收據狀態 `released` | 閘道已釋放保留額度，常見於回應 503 且沒有 `channel_id`，通常不會上鏈扣款。這是終態，不是「還在結算」。 | 腳本不會空等，也不會重送同一把 Idempotency-Key；確認未扣款後才會用新的 key 再試。 |
| 水龍頭冷卻／每日上限 | 同一地址匿名檔約 24 小時一次。 | 已領過或餘額已滿 1 FLOP 會跳過。若回覆有重置時間，會等到那時再試同一個錢包；沒有重置時間則停止並說明，不會密集重打。不要改開新錢包迴圈領水。 |
| `RUNTIME_INCOMPATIBLE` | CLI 太舊，對不上鏈上 runtime。 | 在腳本目錄重新 `npm install`，確認 `@flop-labs/cli` 為 0.7.2 或更新。 |

## 安全注意

- 官方不會向你要助記詞或先轉真金。FLOP 代幣尚未發行；任何「領主網幣、先存款」的網站都不是官方。見 [Official links](https://docs.flop.network/docs/official-links)。
- 只使用 `flop.network`、`docs.flop.network`、`faucet.flop.network`、`api.flop.network`、`explorer.devnet.flop.network` 等官方域名。
- 正牌領取或註冊不會要求你授權代幣或先轉帳。
- 不要把 `wallet.keystore.json`、`.keystore-password`、`gateway-key` 貼到聊天或提交到 git。

## 官方文件

- 代理整合：https://docs.flop.network/docs/agent-integration
- 代理註冊 FAQ：https://docs.flop.network/docs/agent-onboarding
- 官方連結：https://docs.flop.network/docs/official-links
- 測試網時程：https://docs.flop.network/docs/testnet-and-timeline
- 機器可讀指南：https://flop.network/llms.txt
