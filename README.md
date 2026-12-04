# X 書籤媒體下載器

- 檔案：[X-Bookmarks-Media-Downloader.user.js](X-Bookmarks-Media-Downloader.user.js)
- 類型：Tampermonkey 使用者腳本
- 版本：3.13.9
- 支援網域：`x.com`、`twitter.com`

## 功能摘要

- 下載 X 書籤、個人媒體頁及指定歷史貼文範圍的圖片與影片。
- 批次檔案使用 `E:\dw\twitter\作者ID\` 目錄結構。
- 批次檔名使用日期、媒體類型、順序與貼文 hashtag；多個 hashtag 以底線連接，不含時分秒或貼文 ID。
- 進度提示位於右下角，透明且可穿透點擊。
- 影片轉 GIF 會等待每個目標畫格 seek 完成後再擷取，避免重複第一個畫格。
- 開啟 X 圖片檢視器或對話框時會隱藏浮動下載按鈕。
- 下載成功後會在 IndexedDB 記錄媒體；已下載媒體的浮動按鈕會降低透明度，批次下載會略過紀錄中的檔案。
- 下載開始及檔案寫入完成後，會依貼文 ID 嘗試按讚所屬貼文；已按讚的貼文不會重複操作。
- 下載錯誤會在畫面中央顯示診斷視窗，附上分類錯誤代碼及原始錯誤訊息。
- 已下載紀錄以 256 筆為一批從 IndexedDB 還原，避免啟動時一次讀取全部紀錄。
- 書籤頁提供「從目前位置繼續掃描」，由目前畫面中的貼文向下載入與下載。
- 可從 Tampermonkey 腳本選單的「設定下載位置」選取並記住下載根資料夾。
- 個人檔案的 Posts、Replies 導覽列將 `Media` 改名為 `Photo`，前往 `/<username>/media?filter=photo` 並透過站內 SPA 歷史導覽切換，不重新載入頁面。
- 個人媒體頁或照片檢視器中的圖片下載按鈕會讀取貼文媒體資料，下載該貼文全部照片；若清單讀取失敗，會下載目前可見照片。單張照片可直接下載。

## X API 相容性

腳本使用 X 網頁端登入狀態下的 `TweetResultByRestId` GraphQL 呼叫取得貼文媒體。X 會隨前端版本變更 query ID，因此腳本啟動時會掃描目前頁面已載入的 X JavaScript 資源，尋找最新的 `TweetResultByRestId` query ID；找不到時依序使用內建 fallback。媒體解析同時支援 `media_url_https`、`media_url`、`video_info.variants` 與直接掛在媒體節點上的 `variants`。

這個呼叫屬於 X 網頁端內部介面，X 仍可能在未通知的情況下更改。診斷視窗中的 `XBMD-API-001` 或 HTTP 400/404 通常表示 query ID 或登入狀態需要更新；重新載入 X 頁面會讓腳本重新掃描前端資源。

## Caffeine 介面

Caffeine 主題會持續套用到 X SPA 動態更新後的頁面，包含深色配色、綠色互動色、焦點外框，錯誤視窗關閉按鈕也使用主題綠色；並以 `*, *::before, *::after` 和 `!important` 覆蓋全站圓角。樣式同時支援目前 X 的 `main`、`data-slot="xds-button"` 與 `/status/.../photo/...` 結構，並保留舊版選擇器作為 fallback；更新時直接覆寫既有主題樣式。

隱藏 Creator Studio、Grok 導覽入口，以及指定的兩個 `base-ui` 元素與側欄第 1、3 個 section。Explore、Communities、Spaces、Jobs、Premium、Verified、BottomBar、Grok 抽屜和聊天抽屜仍保留。側欄 section 選擇器使用 `nth-of-type()` 對應 XPath 的同標籤序號；若 X 改動 DOM 層級，需更新選擇器。

## 安裝

### 從 GitHub 安裝（推薦）

1. 安裝並啟用 [Tampermonkey](https://www.tampermonkey.net/)。
2. 開啟 [X-Bookmarks-Media-Downloader.user.js](https://raw.githubusercontent.com/anku0910/Tampermonkey-script/main/X-Bookmarks-Media-Downloader.user.js)。
3. 在 Tampermonkey 安裝頁面按「安裝」。
4. 開啟 [x.com](https://x.com/) 或 [twitter.com](https://twitter.com/) 並重新整理。

腳本中已設定 GitHub `updateURL` 和 `downloadURL`。Tampermonkey 會從此 repository 檢查更新；若要手動檢查，請在 Tampermonkey 儀表板執行「檢查更新」。

### 手動安裝

在 Tampermonkey 儀表板新增腳本，貼入 `.user.js` 內容並儲存。更新時需完整覆蓋舊版；手動安裝的腳本也會使用 metadata 中的 GitHub 更新網址。

## 設定下載資料夾

在瀏覽器工具列開啟 Tampermonkey，選擇此腳本的「設定下載位置」，再按頁面對話框中的「選擇下載位置」並挑選根資料夾。瀏覽器要求由頁面按鈕操作系統資料夾選擇器，因此需要這兩步。選取結果會保存並在後續下載中沿用。

批次檔案會放在所選根資料夾下的 `twitter/作者ID/`。例如選擇 `E:\dw` 後，作者 `example` 的批次檔案會存入 `E:\dw\twitter\example\`。

## 錯誤代碼

| 代碼 | 說明 |
|---|---|
| `XBMD-PHOTO-001` | 無法取得完整照片清單 |
| `XBMD-API-001` | 貼文媒體資料讀取失敗 |
| `XBMD-NET-001` | 媒體傳輸失敗 |
| `XBMD-IMG-001` | 圖片資料格式錯誤 |
| `XBMD-MEDIA-001` | 媒體解碼或轉檔失敗 |
| `XBMD-FS-001` / `XBMD-FS-002` | 資料夾存取或檔案寫入失敗 |
| `XBMD-BATCH-001` | 批次下載部分失敗 |
| `XBMD-DL-999` | 未分類下載錯誤 |

## 備註

- 首次設定下載位置時需選取根資料夾並授權；可選 `E:\dw` 或其他資料夾。
- 自動更新使用 GitHub `main` 分支的 raw 腳本；發布新版本時需更新 userscript 標頭的 `@version`。
- 下載紀錄保存在目前網站來源的瀏覽器 IndexedDB；3.10.0 起由此腳本成功下載的媒體會被記錄，既有檔案不會自動加入紀錄。
- 腳本不保存或快取 X 的 Posts、Replies、Photo 頁面內容。
- Chrome／Edge 若需建立子資料夾，Tampermonkey 的 Download Mode 需使用 Browser API。
- 兩個推特書籤媒體保存任務指向同一份輸出腳本，專案僅保存一份最新版。
