'use client';

/** 订阅状态读取失败时的提示与重试（点击后显示处理中并刷新当前页） */
import { useState } from 'react';

export function SubscriptionLoadError({
  message,
  retryLabel,
  loadingLabel,
}: {
  message: string;
  retryLabel: string;
  loadingLabel: string;
}) {
  const [retrying, setRetrying] = useState(false);
  return (
    <div className="hint" role="alert">
      <p>{message}</p>
      <button
        type="button"
        className="button secondary"
        disabled={retrying}
        onClick={() => {
          setRetrying(true);
          window.location.reload();
        }}
      >
        {retrying ? loadingLabel : retryLabel}
      </button>
    </div>
  );
}
