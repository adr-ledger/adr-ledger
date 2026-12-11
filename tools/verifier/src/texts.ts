// 檢查項目之白話說明（CLI 與網頁共用；繁體中文）。

export type GroupId = 'format' | 'record' | 'inclusion' | 'signature' | 'timestamp' | 'anchor' | 'confirmation' | 'chain' | 'crosscheck' | 'certificate' | 'custody';

export interface GroupText {
  no: string;
  title: string;
  proves: string;
  notProves: string;
}

export const GROUPS: Record<GroupId, GroupText> = {
  format: {
    no: '0',
    title: '檔案格式與版本',
    proves: '證明包與原文檔的欄位齊全、版本是本驗證器支援的規格（adr-ledger/0.1），後面的檢查才有東西可驗。',
    notProves: '格式正確本身不證明任何事實；只是「可以開始驗」。',
  },
  record: {
    no: '1',
    title: '原文沒被改',
    proves:
      '用原文和該筆的鹽（或主秘密 m）重新算出指紋，與 ADR Ledger 當時收到的指紋相同：持有人現在拿出來的這份原文，和送交存證時的那份一字不差。',
    notProves:
      '不證明原文內容為真、動作合法或在授權範圍內；也不證明這份紀錄忠實反映代理人實際行為（送件前就造假或替換，ADR Ledger 無從得知）。',
  },
  inclusion: {
    no: '2',
    title: '紀錄在當批總指紋內',
    proves:
      '這一筆的指紋確實被編進 ADR Ledger 那一批紀錄的「總指紋」（Merkle 樹根）裡，位置、批次大小都對得上；事後要抽掉或替換這一筆，總指紋就會變。',
    notProves: '不證明同一批中沒有漏記的動作；只證明「這一筆在裡面」，不證明「沒送來的不存在」。',
  },
  signature: {
    no: '3',
    title: 'ADR Ledger 簽發',
    proves:
      '收據與總指紋由 ADR Ledger 的金鑰簽發，簽完後沒被改過；簽章所用金鑰的指紋在驗證器內建的 ADR Ledger 金鑰清單中，或與使用者以 --trust-key 指定（應先與 ADR Ledger 公開的指紋比對）者相同。代理人簽章也證明送件者持有登錄的代理人金鑰。',
    notProves:
      '證明包所附的金鑰快照本身不證明金鑰屬於 ADR Ledger：任何人都能自產金鑰、自簽收據。金鑰不在內建清單又未指定信任指紋時本項「未驗」、結論「無法驗證」；以 --trust-key 指定時，結論只在該指紋確為 ADR Ledger 公開者時才有意義。示範（demo）金鑰私鑰公開，不具證據力。ADR Ledger 的簽章本身不證明時間點——ADR Ledger 自己寫的時間可以是假的。',
  },
  timestamp: {
    no: '4',
    title: '時間點',
    proves: '獨立時戳機構（TSA，RFC 3161）對當批總指紋蓋了時戳：這批紀錄（含這一筆）不晚於時戳上的時間就已存在。',
    notProves: '只證「不晚於」，不證明事件實際發生的時間，也不證明客戶端時鐘正確。',
  },
  anchor: {
    no: '5',
    title: '連 ADR Ledger 都改不了',
    proves:
      '總指紋再併入區域總樹，總樹根寫進比特幣區塊（OpenTimestamps）：區塊確認之後，連 ADR Ledger 自己也無法改寫或倒填這批紀錄而不被發現。',
    notProves:
      '同樣只證「不晚於」區塊時間；不證明內容為真。比特幣主網的區塊頭可自備（自有節點或兩個公開來源交叉比對）；證明包所附的區塊頭快照只證明花了多少運算，難度低的假區塊頭可以低成本挖出，因此主網快照必須一路連回驗證器內建的難度期檢查點才採用，連不回去就是「未驗」。',
  },
  confirmation: {
    no: '6',
    title: '逐筆確認',
    proves:
      '高風險動作（付款、訂購、刪除等）執行前，代理人記下使用者逐筆確認的結果、方式、時間與確認畫面內容。本項比對：ADR Ledger 看得到的明文申報（人員參與、核可方式、確認步驟）與原文中的確認紀錄相符；確認畫面所列金額、幣別、對象與紀錄中實際執行的參數相同，參數另以雜湊綁定——「確認的」就是「執行的」。',
    notProves:
      '不證明使用者確實看過或理解該畫面、確認者身分屬實，也不證明動作經授權：介面上的確認不等於授權（IETF draft-ietf-wimse-aims-00 §10.7）。確認時間為客戶端時鐘；只比對原文所載之畫面內容，不證明畫面實際長相。需持有人提出原文，未提出時本項未驗、不計入結論。',
  },
  chain: {
    no: '＋',
    title: '設定／輸入／輸出串接',
    proves:
      '多筆紀錄之間以雜湊互相指向：輸入紀錄引用的設定雜湊與設定紀錄一致、輸出紀錄的 intent_hash 指向這筆輸入、同一 trace。證明這幾筆是同一事件的前後段，不是事後拼湊。',
    notProves: '只證明「這幾筆彼此指向」，不證明中間沒有其他未送交的步驟。',
  },
  crosscheck: {
    no: '＋',
    title: '跨證明包與公開鏡像比對',
    proves:
      '同一日誌出現在多份證明包時，ADR Ledger 簽的各版總指紋屬同一歷史：同一大小只有一個樹根，不同大小以一致性證明相連；有公開鏡像時，證明包裡的區域總樹根與鏡像公布者相同。同一大小出現兩個 ADR Ledger 簽的不同樹根，即「ADR Ledger 分叉」的證據。',
    notProves: '只比對本次提供的檔案；ADR Ledger 對未出現在這些檔案中的人出示不同的日誌，本項無從發現。',
  },
  certificate: {
    no: '＋',
    title: '證明書 ADR Ledger 簽發',
    proves: '證明書（JSON）由 ADR Ledger 的金鑰簽發、簽完後沒被改過，內容雜湊與內容相符；金鑰釘選規則與「3. ADR Ledger 簽發」相同。所附證明包另逐筆驗證。',
    notProves: '證明書的主張只在所附證明包與原文通過驗證時成立；證明書本身不證明紀錄內容為真。',
  },
  custody: {
    no: '＋',
    title: '調閱歷程鏈頭錨定',
    proves: '證明書所附的保管紀錄鏈頭（調閱、爭議保全、託管下載、證明書申請等事件的雜湊鏈頭）已併入區域總樹，並取得區域根時戳與比特幣錨定：該鏈頭不晚於時戳／區塊時間即已存在，事後刪改之前的調閱事件會被發現。',
    notProves: '只及於已錨定的那一版鏈頭；其後的事件要等下次總樹發布。不證明調閱事件以外的存取不存在。',
  },
};

export const GROUP_ORDER: GroupId[] = ['format', 'record', 'inclusion', 'signature', 'timestamp', 'anchor', 'confirmation', 'chain', 'crosscheck', 'certificate', 'custody'];
/** 不屬單筆紀錄、於報告另列之檢查組 */
export const CASE_GROUPS: GroupId[] = ['chain', 'crosscheck', 'certificate', 'custody'];

export const VERDICT_TEXT = {
  consistent: '一致',
  inconsistent: '不一致',
  unverifiable: '無法驗證',
} as const;

export const STATUS_MARK = { pass: '✓', fail: '✗', unverified: '未驗' } as const;

export const REASON_TEXT: Record<string, string> = {
  not_provided: '未提供',
  stub: '驗證函式未接上',
  malformed: '輸入格式錯誤或缺漏',
  dependency: '前置檢查未過',
  unsupported: '版本不支援',
  not_pinned: '未釘選 ADR Ledger 金鑰',
  not_trusted: 'TSA 根憑證不在信任清單',
  not_confirmed: '缺區塊頭或確認數不足',
  needs_headers: '主網須自備區塊頭',
  not_linked: '無一致性證明相連',
};
