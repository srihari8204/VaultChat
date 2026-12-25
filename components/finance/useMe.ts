// components/finance/useMe.ts — resolve the current VaultChat user for tagging
// on-device finance rows. Falls back to a stable 'local' id when signed out.

import { useEffect, useState } from 'react';
import { getCurrentUserAsync } from '../../app/(constants)/authService';

export interface Me { id: string; name: string }

export function useMe(): Me | null {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      // A failed read (the keystore can be briefly unavailable) is not "signed
      // out". Falling back to 'local' then would show an empty book and save new
      // rows under an id that is hidden again once the real one can be read.
      for (let attempt = 0; alive; attempt++) {
        try {
          const u = await getCurrentUserAsync();
          if (alive) setMe({ id: u?.id ?? 'local', name: u?.name ?? u?.email ?? 'You' });
          return;
        } catch {
          if (attempt >= 4) return;
          await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
        }
      }
    })();
    return () => { alive = false; };
  }, []);
  return me;
}
