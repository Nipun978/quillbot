import { createContext, useContext } from 'react';

export interface TagNavigationValue {
  onOpenTag?: (rawTag: string, currentFilePath?: string) => void;
  knownTagKeys?: ReadonlySet<string>;
}

const TagNavigationContext = createContext<TagNavigationValue>({});

export const TagNavigationProvider = TagNavigationContext.Provider;

export function useTagNavigation(): TagNavigationValue {
  return useContext(TagNavigationContext);
}
