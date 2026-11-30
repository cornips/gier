import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api';
import { BUILD_LABEL } from '@/lib/build';
import type { PluginActionInfo, PluginFormField } from '@/lib/types';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Label } from './ui/label';
import { RadioGroup, RadioGroupItem } from './ui/radio-group';
import { Textarea } from './ui/textarea';

type Values = Record<string, string>;

const initial = (fields: PluginFormField[]): Values =>
  Object.fromEntries(
    fields.map((f) => [
      f.name,
      f.type === 'choice' ? (f.default ?? f.options[0]?.value ?? '') : '',
    ]),
  );

/** Where the person was when they opened the form; sent along when the action asks for it. */
const clientContext = () => ({
  app: BUILD_LABEL,
  page: window.location.pathname + window.location.search,
  screen: `${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio}x`,
  display: window.matchMedia('(display-mode: standalone)').matches ? 'installed app' : 'browser',
  browser: navigator.userAgent.slice(0, 300),
});

const complete = (fields: PluginFormField[], values: Values) =>
  fields.every((f) =>
    f.type === 'text' ? (values[f.name] ?? '').trim().length >= (f.minLength ?? 1) : true,
  );

/**
 * The form of a plugin action (docs/plugins.md), rendered with the app's own components. It lives in
 * the shell, so closing the menu does not close it.
 */
export function PluginActionDialog({
  action,
  open,
  onOpenChange,
}: {
  action: PluginActionInfo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const fields = action?.form.fields ?? [];
  const [values, setValues] = useState<Values>(() => initial(fields));
  useEffect(() => setValues(initial(action?.form.fields ?? [])), [action]);

  const send = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = Object.fromEntries(
        fields.map((f) => [f.name, f.type === 'text' ? values[f.name]!.trim() : values[f.name]]),
      );
      body.lang = i18n.language.startsWith('nl') ? 'nl' : 'en';
      if (action!.form.context) body.context = clientContext();
      return api.pluginPost(action!.form.post, body);
    },
    onSuccess: () => {
      toast.success(t(action!.form.success));
      setValues(initial(fields));
      onOpenChange(false);
    },
    onError: (e) => {
      const code = e instanceof ApiError ? e.code : '';
      toast.error(t(action!.form.errors?.[code] ?? action!.form.error));
    },
  });

  if (!action) return null;
  const { form } = action;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(form.title)}</DialogTitle>
          {form.description && <DialogDescription>{t(form.description)}</DialogDescription>}
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (complete(fields, values)) send.mutate();
          }}
        >
          {fields.map((f) =>
            f.type === 'choice' ? (
              <RadioGroup
                key={f.name}
                value={values[f.name]}
                onValueChange={(v) => setValues((s) => ({ ...s, [f.name]: v }))}
                className="grid grid-cols-2 gap-2"
                aria-label={t(f.label)}
              >
                {f.options.map((o) => (
                  <Label
                    key={o.value}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2.5 font-normal has-[[data-state=checked]]:border-foreground"
                  >
                    <RadioGroupItem value={o.value} />
                    {t(o.label)}
                  </Label>
                ))}
              </RadioGroup>
            ) : (
              <Textarea
                key={f.name}
                value={values[f.name] ?? ''}
                onChange={(e) => setValues((s) => ({ ...s, [f.name]: e.target.value }))}
                maxLength={f.maxLength}
                rows={f.rows ?? 5}
                required={(f.minLength ?? 1) > 0}
                placeholder={f.placeholder ? t(f.placeholder) : undefined}
                aria-label={t(f.label)}
              />
            ),
          )}
          {form.note && <p className="text-xs text-muted-foreground">{t(form.note)}</p>}
          <DialogFooter>
            <Button type="submit" disabled={!complete(fields, values) || send.isPending}>
              {t(form.submit)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
