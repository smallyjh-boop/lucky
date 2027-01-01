/** 最近一次排盘结果：排盘页写入，“我的”页读取并保存到账号 */
import { createContext, useContext, useState, type ReactNode } from 'react';
import type { SavedReadingInput } from '@lucky/api';

interface CurrentReadingContextValue {
  current: SavedReadingInput | null;
  setCurrent: (reading: SavedReadingInput | null) => void;
}

const CurrentReadingContext = createContext<CurrentReadingContextValue>({
  current: null,
  setCurrent: () => {},
});

export function CurrentReadingProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<SavedReadingInput | null>(null);
  return <CurrentReadingContext.Provider value={{ current, setCurrent }}>{children}</CurrentReadingContext.Provider>;
}

export function useCurrentReading(): CurrentReadingContextValue {
  return useContext(CurrentReadingContext);
}
