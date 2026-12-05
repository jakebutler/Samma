import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpDown, Check, Search, X } from "../icons";
import { Input } from "../ui/input";
import { Tooltip } from "../ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { cn } from "../lib/utils";
import { SORT_LABEL_KEYS, type SortKey } from "./dictionaryViewModel";

const SORT_KEYS = Object.keys(SORT_LABEL_KEYS) as SortKey[];

interface DictionaryToolbarProps {
  listPicker?: ReactNode;
  search: string;
  onSearchChange: (search: string) => void;
  sort: SortKey;
  onSortChange: (sort: SortKey) => void;
}

const ICON_BUTTON_CLASS =
  "grid size-[26px] place-items-center rounded-md text-foreground/50 transition-colors hover:bg-foreground/5 hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 dark:hover:bg-white/6";

export function DictionaryToolbar({
  listPicker,
  search,
  onSearchChange,
  sort,
  onSortChange,
}: DictionaryToolbarProps): ReactElement {
  const { t } = useTranslation();
  const [searchOpen, setSearchOpen] = useState(search !== "");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const closeSearch = (): void => {
    setSearchOpen(false);
    onSearchChange("");
    searchButtonRef.current?.focus();
  };

  return (
    <div className="flex min-w-0 items-center justify-end gap-1">
      {listPicker}
      <div
        className={cn(
          "relative flex h-7 shrink-0 items-center rounded-md border transition-[width,border-color,background-color] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          searchOpen
            ? "w-36 border-border/70 bg-card focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10 dark:border-white/10 dark:bg-surface-1 @[640px]/dictionary:w-44"
            : "w-7 border-transparent"
        )}
      >
        <Tooltip content={t("dictionary.shared.toolbar.search")}>
          <button
            ref={searchButtonRef}
            type="button"
            aria-label={t("dictionary.shared.toolbar.search")}
            aria-expanded={searchOpen}
            onClick={() => {
              setSearchOpen(true);
              searchInputRef.current?.focus();
            }}
            className={ICON_BUTTON_CLASS}
          >
            <Search size={14} />
          </button>
        </Tooltip>
        <div
          inert={!searchOpen}
          className={cn(
            "absolute inset-y-0 start-6 end-0 transition-opacity duration-100 motion-reduce:transition-none",
            searchOpen ? "visible opacity-100" : "invisible opacity-0"
          )}
        >
          <Input
            ref={searchInputRef}
            dir="auto"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") closeSearch();
            }}
            placeholder={t("dictionary.shared.toolbar.searchPlaceholder")}
            aria-label={t("dictionary.shared.toolbar.search")}
            className="input-inline h-[26px] w-full rounded-md border-0 bg-transparent py-0 ps-0 pe-6 text-xs hover:border-0 focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
          />
          <button
            type="button"
            onClick={closeSearch}
            aria-label={t("dictionary.shared.toolbar.closeSearch")}
            className="absolute end-1.5 top-1/2 -translate-y-1/2 text-foreground/40 hover:text-foreground/70"
          >
            <X size={11} />
          </button>
        </div>
      </div>

      <DropdownMenu>
        <Tooltip content={t("dictionary.shared.toolbar.sort")}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("dictionary.shared.toolbar.sort")}
              className={ICON_BUTTON_CLASS}
            >
              <ArrowUpDown size={14} />
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end" className="min-w-36 rounded-lg p-1">
          {SORT_KEYS.map((key) => (
            <DropdownMenuItem
              key={key}
              onSelect={() => onSortChange(key)}
              className="gap-2 rounded-md px-2 py-1.5 text-xs"
            >
              <span className="flex-1">{t(SORT_LABEL_KEYS[key])}</span>
              {key === sort && <Check size={12} className="text-primary" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
