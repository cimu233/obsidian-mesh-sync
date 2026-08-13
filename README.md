# Obsidian MeshSync

**無伺服器的 Obsidian 局域網同步：自動發現設備，加密傳輸，變更後亞秒同步。**

**Server-free Obsidian sync over your LAN: automatic peer discovery, encrypted transfer, and sub-second change propagation.**

## 核心功能 / Core features

- **局域網直連 / LAN peer-to-peer:** Mac、Windows 與手機直接互聯，無需雲端或中繼服務。Mac, Windows, and mobile devices connect directly without a cloud service or relay.
- **自動發現 / Automatic discovery:** 使用經過簽名的 UDP 組播訊息尋找同一局域網內的設備。Finds peers on the same LAN using signed UDP multicast announcements.
- **快速同步 / Fast sync:** Obsidian 建立或修改檔案後，經 80 ms 防抖立即推送。Pushes file creates and changes after an 80 ms debounce.
- **加密傳輸 / Encrypted transfer:** 透過持久 TCP 連線傳輸，訊息使用 AES-256-GCM 加密。Uses persistent TCP connections with AES-256-GCM encrypted messages.
- **離線追趕 / Catch-up:** 手機離開網路期間可以繼續修改；回到電腦所在局域網並恢復 Obsidian 後，自動重連並補齊較新的檔案。A phone can be edited while away, then reconnect and catch up newer files after returning to the desktop LAN and resuming Obsidian.

## 目前範圍 / Current scope

目前支援 macOS、Windows、Android 與 iOS 的 Obsidian 插件入口。電腦會提供手機橋接服務；手機端需要填寫電腦在目前局域網的位址。刪除傳播、衝突副本、手機背景常駐及手機間直連仍在規劃中。

The plugin entrypoint supports Obsidian on macOS, Windows, Android, and iOS. A desktop provides the mobile bridge, and mobile devices need that desktop's current LAN address. Deletion propagation, conflict copies, mobile background operation, and phone-to-phone connections remain planned work.

## 手機設定 / Mobile setup

1. 在電腦與手機開啟同名 vault，安裝並啟用 MeshSync。
2. 將電腦插件設定中的 **Sync key** 複製到手機，兩邊的 **Mobile bridge port** 保持一致（預設 `42179`）。
3. 在手機的 **Desktop LAN address** 填入電腦目前的局域網位址，例如 `192.168.1.20`，再按 **Restart sync**。
4. 狀態列顯示 `LAN sync: 1 peer` 後，新建或修改一個測試筆記；先使用測試 vault 驗證雙向結果。

When the phone leaves the LAN, edits remain in its local vault. After the phone returns to the desktop network and Obsidian is opened or resumed, MeshSync reconnects and exchanges manifests automatically.

## 隱私與網路 / Privacy and network use

- 插件只與目前局域網內的設備通訊，不使用雲端、中繼、分析、廣告或遙測。The plugin communicates only with peers on the current LAN and uses no cloud service, relay, analytics, advertising, or telemetry.
- 桌面發現封包的 IPv4 multicast TTL 為 1；手機橋接使用局域網 WebSocket；檔案清單與內容均以 AES-256-GCM 加密。Desktop discovery uses IPv4 multicast with a TTL of 1; the mobile bridge uses a LAN WebSocket; manifests and contents are encrypted with AES-256-GCM.
- 插件只讀寫目前開啟的 vault，並排除 Obsidian 設定目錄、垃圾桶、Git metadata 與自身狀態目錄。It reads and writes only the open vault, excluding Obsidian's settings directory, trash, Git metadata, and its own state directory.
- 發現封包包含設備名稱與經驗證的 vault identifier，不包含 vault 內容或同步密鑰。Discovery packets contain a device name and authenticated vault identifier, never vault contents or the shared sync key.

## 開發 / Development

```sh
npm install
npm run check
```

Obsidian Release 附件為 `main.js` 與 `manifest.json`；`versions.json` 保留在倉庫中供版本相容性記錄使用。

The Obsidian release attachments are `main.js` and `manifest.json`; `versions.json` remains in the repository as the compatibility record.

## 授權 / License

MeshSync 依照 [GNU General Public License v3.0](LICENSE) 發佈。

MeshSync is released under the [GNU General Public License v3.0](LICENSE).
