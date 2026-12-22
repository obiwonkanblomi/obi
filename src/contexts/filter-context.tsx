import { createContext, useContext, useState, useCallback, useEffect } from 'react';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';

// All Obi users are 18+ already (the welcome AgeGate confirms it), so
// the filter toggle no longer pops a second age-confirmation modal —
// it flips and saves immediately.

interface FilterContextType {
  isFiltered: boolean;
  toggleFilter: () => void;
}

const FilterContext = createContext<FilterContextType>({
  isFiltered: true,
  toggleFilter: () => {},
});

export function FilterProvider({ children }: { children: React.ReactNode }) {
  const { token } = useAuthStore();
  const [isFiltered, setIsFiltered] = useState(true);

  useEffect(() => {
    if (!token) return;
    fetch(`${API_URL}/api/users/me/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(data => {
        if (data.settings?.content_filter === false) setIsFiltered(false);
      })
      .catch(() => {});
  }, [token]);

  const savePreference = useCallback(async (value: boolean) => {
    if (!token) return;
    try {
      await fetch(`${API_URL}/api/users/me/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ contentFilter: value }),
      });
    } catch {}
  }, [token]);

  const toggleFilter = useCallback(() => {
    setIsFiltered((prev) => {
      const next = !prev;
      savePreference(next);
      return next;
    });
  }, [savePreference]);

  return (
    <FilterContext.Provider value={{ isFiltered, toggleFilter }}>
      {children}
    </FilterContext.Provider>
  );
}

export const useFilter = () => useContext(FilterContext);
