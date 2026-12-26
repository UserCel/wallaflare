let toastTimeout: any = null;

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  dismissible?: boolean;
  onClick?: () => void;
  action?: ToastAction;
}

export function showToast(
  msg: string,
  durationOrError: number | boolean = 3000,
  duration: number = 3000,
  options?: ToastOptions
): void {
  const isError = typeof durationOrError === "boolean" ? durationOrError : false;
  const dur = typeof durationOrError === "number" ? durationOrError : duration;
  const toast = document.getElementById("toast");
  const msgEl = document.getElementById("toastMsg");
  const actionBtn = document.getElementById("toastActionBtn") as HTMLButtonElement | null;
  const closeBtn = document.getElementById("toastCloseBtn");
  if (!toast || !msgEl) return;

  msgEl.textContent = msg;
  toast.classList.remove("error", "dismissible");
  toast.onclick = null;
  if (actionBtn) {
    actionBtn.style.display = "none";
    actionBtn.textContent = "";
    actionBtn.onclick = null;
  }
  if (closeBtn) {
    closeBtn.style.display = "none";
    closeBtn.onclick = null;
  }

  if (isError) toast.classList.add("error");
  if (options?.action && actionBtn) {
    toast.classList.add("dismissible");
    actionBtn.textContent = options.action.label;
    actionBtn.style.display = "inline-flex";
    const actionHandler = options.action.onClick;
    actionBtn.onclick = (e: MouseEvent) => {
      e.stopPropagation();
      hideToast();
      actionHandler();
    };
  }
  if (options?.dismissible || options?.onClick) {
    toast.classList.add("dismissible");
    if (closeBtn) {
      closeBtn.style.display = "inline-flex";
      closeBtn.onclick = (e: MouseEvent) => {
        e.stopPropagation();
        hideToast();
      };
    }
    toast.onclick = () => {
      if (options?.onClick) {
        options.onClick();
      } else {
        hideToast();
      }
    };
  }
  toast.classList.add("show");

  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    hideToast();
  }, dur);
}

export function hideToast(): void {
  const toast = document.getElementById("toast");
  const actionBtn = document.getElementById("toastActionBtn") as HTMLButtonElement | null;
  const closeBtn = document.getElementById("toastCloseBtn");
  if (toast) {
    toast.classList.remove("show", "dismissible");
    toast.onclick = null;
  }
  if (actionBtn) {
    actionBtn.style.display = "none";
    actionBtn.textContent = "";
    actionBtn.onclick = null;
  }
  if (closeBtn) {
    closeBtn.style.display = "none";
    closeBtn.onclick = null;
  }
  if (toastTimeout) {
    clearTimeout(toastTimeout);
    toastTimeout = null;
  }
}
