# MeshSync「同步閱讀狀態」技術實作文件

## 1. 本輪目標

在已配對並連線的 MeshSync 裝置之間，同步每篇 Markdown 筆記的閱讀狀態：

1. 目前捲動到的位置。
2. 標題或清單的展開／收起狀態。
3. 裝置離線修改後，重新連上區域網路時自動補齊較新的閱讀狀態。

閱讀狀態同步必須獨立於檔案內容同步。閱讀狀態功能發生錯誤時，不得阻塞檔案傳輸、裝置發現、插件啟動或 Obsidian 操作。

## 2. 最低驗收標準

### 2.1 捲動位置

- Mac 打開筆記並捲動，手機在相同筆記中於 1 秒內移到相近位置。
- 手機離線捲動後關閉 Obsidian；回家重新進入同一區域網路並連線，Mac 再打開該筆記時恢復手機留下的較新位置。
- 遠端狀態套用後，不得觸發反向回傳循環，也不得持續抖動。
- 沒有開啟該筆記時只保存狀態，不強制切換目前頁面。

### 2.2 展開／收起

- 一端收起 Markdown 標題或可折疊清單，另一端在相同筆記中恢復同一組折疊位置。
- 折疊位置以內容錨點識別，不能只靠易受插入行影響的絕對行號。
- 找不到錨點時跳過該項並記錄可讀提示，不得隨意折疊其他內容。
- 折疊適配器無法工作時，捲動位置與檔案內容仍正常同步。

### 2.3 相容性與效能

- 桌面端和手機端均不得在頂層載入 Node.js 內建模組。
- 每次捲動事件不能立即寫入 `data.json` 或立即發送網路訊息。
- 閒置狀態不得新增輪詢；狀態交換只發生於連線、實際狀態變化與必要重試。
- 既有檔案新增、修改、刪除、黑白名單、首次基準、重新連線測試全部保持通過。

## 3. 已確認的技術邊界

### 3.1 可直接使用的公開 API

Obsidian 的 `MarkdownSubView` 公開提供：

```ts
getScroll(): number;
applyScroll(scroll: number): void;
```

因此捲動位置讀取與套用應走公開 API，不直接操作 CodeMirror 的內部捲動容器。

工作區公開事件包括 `active-leaf-change` 與 `layout-change`；插件本身也可用 `registerDomEvent()` 安全註冊並自動清理事件。

### 3.2 折疊狀態限制

公開 `Editor` API 提供：

```ts
editor.exec("toggleFold");
editor.exec("foldAll");
editor.exec("unfoldAll");
```

目前 typings 沒有公開的「列出所有已折疊範圍」接口。實作時不得讓核心同步引擎直接依賴 `currentMode.cm`、CodeMirror 私有 state field 或特定 Obsidian DOM 結構。

折疊能力要放在 `ReadingStateAdapter` 後方。需要 DOM 或內部相容處理時，只能存在於單一適配器檔案中，必須做能力檢查、版本失效保護與無害降級。

## 4. 資料模型

不要給整篇筆記只放一個共同版本號。捲動和折疊會在不同時間變動，應各自合併，避免單純捲動覆蓋另一端剛修改的折疊狀態。

```ts
export interface VersionStamp {
  updatedAt: number;
  deviceId: string;
}

export interface VersionedValue<T> extends VersionStamp {
  value: T;
}

export type MarkdownViewMode = "source" | "preview";

export interface ScrollPosition {
  mode: MarkdownViewMode;
  native: number;
}

export interface FoldAnchor {
  kind: "heading" | "list";
  fingerprint: string;
  occurrence: number;
  lineHint: number;
}

export interface ReadingStateRecord {
  path: string;
  scrollByMode: Partial<Record<MarkdownViewMode, VersionedValue<ScrollPosition>>>;
  folds?: VersionedValue<FoldAnchor[]>;
  lastAccessedAt: number;
}
```

說明：

- `native` 保存 `MarkdownSubView.getScroll()` 的原生值，套用時交回 `applyScroll()`。
- `fingerprint` 使用正規化後的標題文字，或清單起始行的文字摘要。
- `occurrence` 解決同名標題或重複清單文字。
- `lineHint` 只用於縮小搜尋範圍和除錯，不能作為唯一識別。
- `updatedAt` 使用毫秒時間；若相同，以 `deviceId` 字典序決勝，確保每台裝置得到相同結果。
- 每個 vault 最多保存最近 500 篇筆記的閱讀狀態；超出後按 `lastAccessedAt` 移除最久未使用項目。

## 5. 網路協議

將 `PROTOCOL_VERSION` 從 5 升到 6，新增兩種訊息：

```ts
type ReadingStateSummary = {
  path: string;
  sourceScroll?: VersionStamp;
  previewScroll?: VersionStamp;
  folds?: VersionStamp;
};

type SyncMessage =
  | ExistingMessages
  | { type: "readingStateManifest"; states: ReadingStateSummary[] }
  | { type: "readingStatePut"; state: ReadingStateRecord; liveChange?: boolean };
```

### 5.1 連線補齊流程

1. Peer 完成驗證並觸發 `peerConnected`。
2. 雙方照常交換檔案 manifest。
3. 雙方各發送一份 `readingStateManifest`，只含版本摘要，不含完整折疊陣列。
4. 收到摘要後，逐欄比較 `updatedAt`，相同時間再比較 `deviceId`。
5. 本地較新的欄位組成 `readingStatePut` 發給對方。
6. 對方較新的欄位由對方在處理我方摘要時主動發回，因此無需額外 request 訊息。
7. 收到完整狀態後逐欄合併、持久化；若該筆記目前開啟，再交給 UI 適配器套用。

### 5.2 即時更新流程

1. 本地 UI 產生捲動或折疊變化。
2. `ReadingStateController` 更新記憶體中的狀態與版本戳。
3. 使用 300ms trailing throttle 合併連續捲動。
4. 對所有已連線 peer 發送一個 `readingStatePut`。
5. 本地持久化另用 1000ms debounce，減少手機儲存寫入。

每個 live update 只包含一篇筆記。不得在每次捲動時重新枚舉 vault 檔案或重送全部閱讀狀態。

## 6. 合併與衝突規則

比較函式必須純函式化並有單元測試：

```ts
function newer(a: VersionStamp | undefined, b: VersionStamp | undefined): "a" | "b" | "equal";
```

順序：

1. 缺失值輸給存在值。
2. 較大的 `updatedAt` 獲勝。
3. `updatedAt` 相同時，較大的 `deviceId` 獲勝。
4. 版本戳完全相同時視為相同，不重送。

捲動位置按 `source`、`preview` 分開合併；折疊狀態獨立合併。遠端資料不得修改本地版本時間。

裝置時間可能有偏差。第一版沿用專案目前檔案同步的時間模型，同時在狀態面板記錄來源裝置和時間。若真機測試出現時鐘偏差，後續版本改用 Hybrid Logical Clock；本輪禁止把時鐘系統擴張進檔案同步核心。

## 7. 本地持久化

閱讀狀態保存在插件的 `data.json`，加入：

```ts
readingStates: ReadingStateRecord[];
```

不在 vault 裡建立 Markdown 或隱藏同步檔案，避免閱讀狀態本身再次觸發檔案同步。

需要新增統一的設定保存排程器：

- `scheduleSettingsSave()`：合併高頻更新。
- `flushSettingsSave()`：插件卸載、停止同步或重要設定變更時落盤。
- 保證保存串行化，避免 tombstone 回調和閱讀狀態回調同時 `saveData()`，造成後寫覆蓋先寫。

載入時逐項驗證：路徑、mode、有限數值、版本時間、deviceId、陣列大小和 fingerprint 長度。壞資料只丟棄對應記錄並寫 warning，不能令插件啟動失敗。

## 8. UI 擷取與套用

新增 `src/readingStateController.ts`，責任如下：

- 監聽 active leaf、Markdown view mode、捲動與折疊交互。
- 將 Obsidian view 轉換成純資料 `ReadingStateRecord`。
- 收到遠端狀態時，只在同一檔案目前可見時套用；其餘等待使用者打開檔案。
- 管理 throttle、debounce、生命週期與反饋抑制。

### 8.1 防止回彈與循環

套用遠端狀態前設定：

```ts
applyingRemote = {
  path,
  until: Date.now() + 750,
  expectedScroll,
  expectedFoldFingerprint
};
```

在抑制窗口內，與預期狀態相同的本地事件不建立新版本戳、不回傳網路。使用者在窗口內做出明顯不同的操作仍應被接受，因此不能單純忽略 750ms 內的所有事件。

### 8.2 捲動位置

- 從目前 `MarkdownView` 取得 active subview。
- 擷取時呼叫 `getScroll()`；結果必須是 finite number。
- 套用時等待 leaf 和 mode 完成布局，使用至多兩次 `requestAnimationFrame()`，再呼叫 `applyScroll()`。
- 套用後讀回一次；容許因手機畫面高度、字型和換行差異產生小幅偏差。
- 不使用固定 `setTimeout(1000)` 阻塞，也不在後台輪詢頁面。

### 8.3 折疊適配器

新增 `src/readingStateAdapter.ts`：

```ts
export interface ReadingStateAdapter {
  captureFolds(view: MarkdownView): FoldAnchor[] | null;
  applyFolds(view: MarkdownView, folds: FoldAnchor[]): Promise<ApplyFoldResult>;
  supportsFolds(view: MarkdownView): boolean;
}
```

實作順序：

1. 使用公開 Editor 命令完成套用：保存游標與選區，`unfoldAll`，逐一解析錨點、暫時定位游標並 `toggleFold`，最後恢復游標與選區。
2. 擷取只透過已驗證的折疊交互與可辨識的折疊標記建立錨點。
3. 若 Obsidian 當前 mode 沒有足夠訊息安全地識別折疊項，回傳 `null`，保留既有折疊資料且顯示「此模式暫不支援折疊狀態擷取」。
4. 所有 DOM selector 或相容邏輯集中在此檔案，主程式與 SyncEngine 不得出現 CodeMirror 私有屬性。
5. 單一錨點套用失敗時繼續處理其餘項目，最後回報 applied、missing、failed 數量。

折疊錨點解析：先在 `lineHint ± 30` 行尋找 fingerprint，再搜尋全文；同名內容用 occurrence 決定。若仍無唯一結果，跳過。

## 9. SyncEngine 邊界

`SyncEngine` 只處理純資料與網路，不引用 Obsidian view：

```ts
interface SyncEngineOptions {
  // existing options...
  readingStates?: ReadingStateRecord[];
  onReadingStatesChanged?: (states: ReadingStateRecord[]) => void;
}

notifyLocalReadingState(state: ReadingStateRecord): void;
```

新增事件：

- `readingStateReceived(state, peerId, peerName)`：交給 controller 判斷是否立即套用。
- `readingStateSent(path, peerId, peerName)`：送入狀態面板活動記錄。
- `readingStateSkipped(path, reason)`：顯示版本相同、路徑被排除或適配器不支援。

閱讀狀態遵循檔案黑白名單：被排除的筆記不得發送或接受閱讀狀態。檔案被刪除時同步移除對應閱讀狀態；不另外建立閱讀狀態 tombstone。

## 10. 狀態面板

在既有狀態面板中增加「閱讀狀態」活動，不另做常駐側欄：

- `Mac → Phone：已同步〈筆記名〉捲動位置`
- `Phone → Mac：已套用〈筆記名〉2 個折疊位置`
- `已保存，等待打開〈筆記名〉後套用`
- `找不到 1 個折疊錨點，已跳過`
- `目前閱讀模式暫不支援折疊擷取；檔案與捲動同步正常`

不得只顯示 `Scanning` 或無來源方向的「完成」。來源裝置、接收裝置、筆記和動作都要清楚。

## 11. 預計修改的檔案

- `src/types.ts`：閱讀狀態資料型別、兩種協議訊息、protocol 6、settings 欄位。
- `src/readingState.ts`：驗證、版本比較、逐欄合併、摘要、LRU 修剪等純函式。
- `src/readingStateAdapter.ts`：Obsidian UI 擷取與折疊相容層。
- `src/readingStateController.ts`：事件、節流、套用、防循環。
- `src/syncEngine.ts`：連線 manifest、即時 put、接收合併、事件。
- `src/main.ts`：生命週期、持久化排程、controller 與 engine 接線。
- `src/syncStatus.ts` / `src/statusView.ts`：閱讀狀態活動與清晰方向。
- `tests/readingState.test.ts`：純函式與壞資料測試。
- `tests/readingStateController.test.ts`：節流、延遲套用、防回彈。
- `tests/integration.test.ts` / `tests/mobileIntegration.test.ts`：雙端即時與重連補齊。
- `tests/traffic.test.ts`：高頻捲動合併與閒置零流量驗證。

## 12. 測試清單

### 12.1 單元測試

- 每個欄位的 LWW 比較和 deviceId tie-break。
- source/preview 捲動互不覆蓋。
- 捲動更新不覆蓋較新的 folds，folds 更新不覆蓋較新的 scroll。
- 重複封包冪等，不重複持久化或發送。
- 非 finite scroll、過長 fingerprint、非法 path、超大 folds 陣列被拒絕。
- LRU 只保留 500 篇，近期項目不被移除。
- 遠端套用產生的 DOM 事件不回傳。

### 12.2 整合測試

- A 線上捲動，B 在 1 秒內收到。
- A 離線更新、B 保持舊狀態；重連後 A 的較新欄位補到 B。
- A 更新 scroll、B 更新 folds；重連後兩項都保留。
- 完全相同狀態重連時只交換摘要，不重送完整 state。
- 路徑被 B 黑名單排除時，B 不接受該閱讀狀態。
- 連線中斷後的下一次 manifest 自動補齊，不依賴手動 Restart。

### 12.3 流量驗證

- 模擬 5 秒內 300 次 scroll event，完整 `readingStatePut` 數量受 throttle 約束，目標不超過 20 個。
- 連線後 60 秒無操作，除既有必要 discovery/keepalive 外，不新增閱讀狀態封包。
- manifest 只傳摘要；500 篇狀態時記錄封包 byte 數並設回歸上限。

### 12.4 真機驗收

自動測試不能證明 Obsidian 手機 UI 的實際折疊 DOM 與生命週期。程式碼完成後由使用者在 Mac + 手機做以下小範圍測試：

1. 同一 Wi-Fi，兩端打開同一篇含 5 個標題和清單的測試筆記。
2. Mac 捲動並收起兩項，觀察手機位置、折疊及狀態面板。
3. 手機離線後改變位置與折疊，關閉再開啟 Obsidian。
4. 手機回到 Mac 所在網路，確認無需重新配對即可補齊。
5. 確認檔案內容、刪除、黑白名單同步沒有退化。

## 13. 實作順序與停手條件

1. 先完成純資料模型、合併和驗證測試。
2. 加協議訊息與兩端重連補齊，完成整合測試。
3. 接入公開 scroll API，完成節流、防回彈和延遲套用。
4. 實作折疊適配器，先以一篇代表性筆記驗證 source mode，再驗證 preview mode。
5. 接入狀態面板。
6. 執行 `npm run check` 和網路流量檢查。

遇到以下情況立即停止增加局部補丁，回到適配器邊界重新判斷：

- 同一 Obsidian 版本內，折疊擷取連續兩次無法穩定定位。
- 必須讓 SyncEngine 或 transport 直接依賴 CodeMirror 私有結構。
- 手機端載入出現 Node.js built-in、動態 import 或啟動時間明顯退化。
- 套用閱讀狀態造成內容修改、檔案 mtime 變化或同步循環。

## 14. 完成定義

只有同時具備以下證據才能把專案板該工作項標為完成：

- `npm run check` 全部通過。
- 新增的單元、雙端重連、手機模擬與流量測試通過。
- build 產物可通過 mobile-load 與 desktop-builtins 檢查。
- 真機驗收中，Mac 與至少一台手機完成即時、離線重連及折疊測試。
- 狀態面板能指出來源、接收端、筆記、同步內容和失敗原因。

程式碼測試完成但尚未做真機測試時，只能標記為「程式碼完成，等待真機驗收」。

## 15. 本次實作驗證記錄

截至 2026-08-16，本地程式碼驗證結果：

- `npm run check`：通過；34 個測試、lint、TypeScript build、手機載入檢查和桌面內建模組檢查均通過。
- LAN 雙端閱讀狀態整合測試：即時狀態 1 個加密 TCP frame、336 bytes；離線重連後 source/preview 狀態均補齊。
- 檔案同步回歸測試：既有新增、修改、刪除、首次基準、斷點補齊、黑白名單和傳輸重試測試保持通過。
- 閒置傳輸測試：5.2 秒內沒有閱讀狀態操作；除既有 discovery 與握手外沒有新增閱讀狀態封包。
- 300ms trailing scroll throttle 已落在 controller；目前自動化測試覆蓋引擎協議與重連，尚未在真實 Obsidian DOM 內量測 300 次滾動事件的最終封包數。
- Mac＋手機的實際 UI、折疊 DOM、VPN/熱點切換仍需使用者真機驗收；這些結果不能由本地 Vitest 代替。
