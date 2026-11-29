import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { bestPromotion, parsePromotion } from '@gier/core/browser';
import { api, ApiError } from '@/lib/api';
import type { ListingView } from '@/lib/types';
import { euro, parseEuroInput } from '@/lib/format';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';

/**
 * For a shop that blocks Gier: the user types the price (and a multi-buy deal) they see in their own
 * browser. It is stored like a price Gier read, so it counts in the history and the deal verdict.
 */
export function ManualPriceDialog({
  listing,
  open,
  onOpenChange,
}: {
  listing: ListingView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [price, setPrice] = useState('');
  const [promotion, setPromotion] = useState('');
  const [inStock, setInStock] = useState(true);
  const cents = parseEuroInput(price);
  const promo = promotion.trim() ? parsePromotion(promotion) : null;
  const promoUnclear = Boolean(promotion.trim()) && !promo;
  const save = useMutation({
    mutationFn: () =>
      api.manualPrice(listing.id, {
        priceCents: cents!,
        promotion: promotion.trim() || null,
        inStock,
      }),
    onSuccess: (detail) => {
      qc.setQueryData(['product', detail.id], detail);
      void qc.invalidateQueries({ queryKey: ['products'] });
      toast.success(t('manualPrice.saved'));
      setPrice('');
      setPromotion('');
      onOpenChange(false);
    },
    onError: (e) =>
      toast.error(
        e instanceof ApiError && e.code === 'promotion_not_understood'
          ? t('manualPrice.promoUnclear')
          : String(e),
      ),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('manualPrice.title', { store: listing.storeName })}</DialogTitle>
          <DialogDescription>{t('manualPrice.hint')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (cents && !promoUnclear) save.mutate();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="manual-price">{t('manualPrice.price')}</Label>
            <Input
              id="manual-price"
              inputMode="decimal"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder="€ 7,99"
              className="w-40 tabular"
              required
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="manual-promo">{t('manualPrice.promotion')}</Label>
            <Input
              id="manual-promo"
              value={promotion}
              onChange={(e) => setPromotion(e.target.value)}
              placeholder={t('manualPrice.promotionPlaceholder')}
              aria-describedby="manual-promo-hint"
            />
            <p id="manual-promo-hint" className="text-xs text-muted-foreground" aria-live="polite">
              {promoUnclear
                ? t('manualPrice.promoUnclear')
                : promo && cents && bestPromotion([promo], cents, true)
                  ? t('manualPrice.promoPreview', {
                      count: promo.quantity,
                      price: euro(bestPromotion([promo], cents, true)!.unitCents),
                    })
                  : t('manualPrice.promotionHint')}
            </p>
          </div>
          <Label className="flex items-center gap-2 font-normal">
            <Checkbox checked={inStock} onCheckedChange={(v) => setInStock(v === true)} />
            {t('manualPrice.inStock')}
          </Label>
          <DialogFooter>
            <Button type="submit" disabled={!cents || promoUnclear || save.isPending}>
              {t('manualPrice.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
