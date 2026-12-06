"use client";

import { ApiError } from "@nudgeon/api-client";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () => {
      // A protected request can also return 401 for an invalid verification code.
      // Recheck the session before sending the operator through sign-in.
      const recheckSession = (error: Error) => {
        if (error instanceof ApiError && error.status === 401) {
          void client.invalidateQueries({ queryKey: ["me"], exact: true });
        }
      };
      const client: QueryClient = new QueryClient({
        queryCache: new QueryCache({ onError: (error, query) => {
          if (query.queryKey[0] !== "me") recheckSession(error);
        } }),
        mutationCache: new MutationCache({ onError: recheckSession }),
        defaultOptions: {
          queries: { retry: 1, staleTime: 10_000 },
        },
      });
      return client;
    },
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
