-- 工作所在的 git worktree 與分支；未綁定或舊資料為 NULL。
ALTER TABLE work_items ADD COLUMN worktree_path TEXT;

ALTER TABLE work_items ADD COLUMN branch_name TEXT;
