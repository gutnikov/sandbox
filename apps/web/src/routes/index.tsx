import { createFileRoute } from '@tanstack/react-router';
import { Button } from '@/components/ui/button';

export const Route = createFileRoute('/')({
  component: LandingPage,
});

function LandingPage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col items-center justify-center gap-6 px-6 text-center">
      <h1 className="text-4xl font-semibold tracking-tight">zerotomvp</h1>
      <p className="text-muted-foreground">
        One click from idea to a running sandbox - in your own GitHub, Supabase, Railway and
        Cloudflare accounts.
      </p>
      <Button asChild size="lg">
        <a href="/api/auth/github/start">Create sandbox</a>
      </Button>
    </main>
  );
}
