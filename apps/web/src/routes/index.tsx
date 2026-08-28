import { useEffect } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { fetchSession, startAuthorization } from '@/lib/api';

export const Route = createFileRoute('/')({
  validateSearch: z.object({ error: z.string().optional() }),
  component: LandingPage,
});

function LandingPage() {
  const { error } = Route.useSearch();
  const navigate = useNavigate();
  const session = useQuery({ queryKey: ['session'], queryFn: fetchSession });

  // A signed-in visitor already has a sandbox in flight; take them to it.
  useEffect(() => {
    if (session.data?.viewer && !error) void navigate({ to: '/project' });
  }, [session.data, error, navigate]);

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-8 px-6 text-center">
      <div className="space-y-4">
        <h1 className="text-5xl font-semibold tracking-tight">zerotomvp</h1>
        <p className="text-lg text-muted-foreground">
          One click from idea to a running sandbox &mdash; in your own GitHub, Supabase, Railway and
          Cloudflare accounts. You keep everything.
        </p>
      </div>

      {error ? (
        <p
          role="alert"
          className="w-full rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </p>
      ) : null}

      <Button size="lg" onClick={() => startAuthorization('github')}>
        Create sandbox
      </Button>

      <p className="text-xs text-muted-foreground">
        We will ask GitHub for permission to create one repository in your account.
      </p>
    </main>
  );
}
