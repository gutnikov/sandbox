import type { ProviderId, StepView, TargetChoice } from '@zerotomvp/contract';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

const stepLabels: Record<string, string> = {
  github_repo: 'Repository',
  supabase_project: 'Storage project',
  supabase_bucket: 'Bucket',
  railway_service: 'Hosting service',
  railway_variables: 'Service variables',
  cloudflare_dns: 'DNS record',
  domain_verify: 'Domain verification',
  first_deploy: 'First deployment',
};

/** Terminal, in-flight and waiting states read differently to a person watching. */
function tone(step: StepView): {
  label: string;
  variant: 'default' | 'secondary' | 'destructive' | 'outline';
} {
  switch (step.state) {
    case 'succeeded':
      return { label: 'Done', variant: 'default' };
    case 'running':
      return { label: 'Working…', variant: 'secondary' };
    case 'waiting_on_provider':
      return { label: 'Waiting', variant: 'secondary' };
    case 'awaiting_choice':
      return { label: 'Needs a choice', variant: 'secondary' };
    case 'failed':
      return { label: 'Failed', variant: 'destructive' };
    case 'paused_needs_reconnect':
      return { label: 'Paused', variant: 'destructive' };
    case 'blocked':
      return { label: 'Waiting on another step', variant: 'outline' };
    default:
      return { label: 'Not started', variant: 'outline' };
  }
}

export function StepList({
  steps,
  choices,
  onChoose,
  onRetry,
  busy,
}: {
  steps: StepView[];
  choices: Record<string, TargetChoice[] | undefined>;
  onChoose: (provider: ProviderId, choice: TargetChoice) => void;
  onRetry: (step: string) => void;
  busy: boolean;
}) {
  if (steps.length === 0) return null;

  return (
    <ul className="divide-y divide-border/60 border-t border-border/60">
      {steps.map((step) => {
        const state = tone(step);
        const options = choices[step.provider];

        return (
          <li key={step.id} className="space-y-2 py-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm">{stepLabels[step.id] ?? step.id}</span>
              <Badge variant={state.variant}>{state.label}</Badge>
            </div>

            {step.resourceRef ? (
              <p className="font-mono text-xs text-muted-foreground">
                {step.resourceUrl ? (
                  <a
                    className="underline underline-offset-2"
                    href={step.resourceUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {step.resourceRef}
                  </a>
                ) : (
                  step.resourceRef
                )}
              </p>
            ) : null}

            {step.blockedReason ? (
              <p className="text-xs text-muted-foreground">{step.blockedReason}</p>
            ) : null}

            {step.choicePrompt ? (
              <div className="space-y-2 rounded-md border border-border/60 bg-muted/40 p-3">
                <p className="text-xs">{step.choicePrompt}</p>
                <div className="flex flex-wrap gap-2">
                  {(options ?? []).map((choice) => (
                    <Button
                      key={choice.id}
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => onChoose(step.provider, choice)}
                    >
                      {choice.label}
                      {choice.detail ? (
                        <span className="ml-1 opacity-70">· {choice.detail}</span>
                      ) : null}
                    </Button>
                  ))}
                  {options && options.length === 0 ? (
                    <span className="text-xs text-muted-foreground">
                      Nothing to choose from yet.
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {step.failure ? (
              <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
                <p className="text-xs text-destructive">{step.failure.cause}</p>
                {step.failure.remedy ? (
                  <p className="text-xs text-destructive/80">{step.failure.remedy}</p>
                ) : null}
                {step.failure.incidentRef ? (
                  <p className="text-xs text-destructive/70">
                    Reference {step.failure.incidentRef} — this one is on us.
                  </p>
                ) : null}
                {step.failure.retryable ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onRetry(step.id)}
                  >
                    Try again
                  </Button>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
