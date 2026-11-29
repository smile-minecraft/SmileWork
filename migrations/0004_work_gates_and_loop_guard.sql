-- 工作類型：feature／bugfix／refactor／chore；NULL 代表舊資料或未分類。
ALTER TABLE work_items ADD COLUMN work_type TEXT CHECK (
  work_type IS NULL OR work_type IN ('feature', 'bugfix', 'refactor', 'chore')
);

-- 是否要求先有失敗證據、修正後再通過（Red-Green 驗證鏈）；bugfix 建立時預設開啟。
ALTER TABLE work_items ADD COLUMN require_repro INTEGER NOT NULL DEFAULT 0 CHECK (
  require_repro IN (0, 1)
);

-- 驗證失敗次數上限；達到上限仍未通過時由 verify_run 自動把工作轉成 blocked。
ALTER TABLE work_items ADD COLUMN max_verify_attempts INTEGER CHECK (
  max_verify_attempts IS NULL OR max_verify_attempts > 0
);
