import { useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { useDialog } from "../lib/useDialog";

interface SheetProps {
  title: ReactNode;
  label: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  variant?: "modal" | "bottom";
  wide?: boolean;
}

/** 對話框外殼：桌面置中；手機依 variant 變成全螢幕或底部面板。 */
export function Sheet({
  title,
  label,
  onClose,
  children,
  footer,
  variant = "modal",
  wide = false,
}: SheetProps) {
  const ref = useRef<HTMLDivElement>(null);
  useDialog(ref, true, onClose);

  return (
    <div className={`modal-backdrop ${variant}`} onClick={onClose}>
      <div
        ref={ref}
        className={`modal-card ${wide ? "wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title">{title}</div>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm"
            onClick={onClose}
            aria-label="關閉"
          >
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
