import { dashboardActionSchema, t, type DashboardAction } from '@openvizpilot/shared';
import { getTableau, selectionUpdateType, type Dashboard, type Worksheet } from './api';

/** Wie findWorksheet der Tools, aber in der Sprache der Person: Die Meldung erscheint im Chat, nicht beim Modell. */
function requireWorksheet(dashboard: Dashboard, name: string): Worksheet {
  const ws = dashboard.worksheets.find((w) => w.name === name);
  if (ws) return ws;
  const available = dashboard.worksheets.map((w) => `"${w.name}"`).join(', ');
  throw new Error(t('action.error.worksheetNotFound', undefined, { name, available }));
}

/**
 * Führt eine vom LLM VORGESCHLAGENE Dashboard-Aktion aus.
 *
 * SICHERHEITSINVARIANTE: Diese Funktion wird ausschließlich aus dem
 * Klick-Handler eines Action-Chips aufgerufen — nie aus dem Agenten-Loop,
 * nie aus einem Tool-Call, nie automatisch. Das ist die Human-in-the-Loop-
 * Absicherung gegen Prompt-Injection über Dashboard-Inhalte.
 */
export async function executeDashboardAction(
  action: DashboardAction,
  dashboard: Dashboard,
): Promise<string> {
  // Zweite Validierung zum Ausführungszeitpunkt (Defense in depth).
  const validated = dashboardActionSchema.safeParse(action);
  if (!validated.success) {
    throw new Error(t('action.error.invalid'));
  }
  const a = validated.data;

  switch (a.type) {
    case 'apply_filter': {
      const ws = requireWorksheet(dashboard, a.worksheet);
      if (!ws.applyFilterAsync) {
        throw new Error(t('action.error.applyFilterUnsupported'));
      }
      await ws.applyFilterAsync(a.field, a.values, 'replace', { isExcludeMode: false });
      return t('action.done.applyFilter', undefined, { field: a.field, values: a.values.join(', '), worksheet: ws.name });
    }
    case 'clear_filter': {
      const ws = requireWorksheet(dashboard, a.worksheet);
      if (!ws.clearFilterAsync) {
        throw new Error(t('action.error.clearFilterUnsupported'));
      }
      await ws.clearFilterAsync(a.field);
      return t('action.done.clearFilter', undefined, { field: a.field, worksheet: ws.name });
    }
    case 'set_parameter': {
      const parameters = await dashboard.getParametersAsync();
      const parameter = parameters.find((p) => p.name === a.parameter);
      if (!parameter) {
        const available = parameters.map((p) => `"${p.name}"`).join(', ') || t('action.error.none');
        throw new Error(t('action.error.parameterNotFound', undefined, { name: a.parameter, available }));
      }
      if (!parameter.changeValueAsync) {
        throw new Error(t('action.error.setParameterUnsupported'));
      }
      await parameter.changeValueAsync(a.value);
      return t('action.done.setParameter', undefined, { parameter: a.parameter, value: a.value });
    }
    case 'select_marks': {
      const ws = requireWorksheet(dashboard, a.worksheet);
      if (!ws.selectMarksByValueAsync) {
        throw new Error(t('action.error.selectMarksUnsupported'));
      }
      await ws.selectMarksByValueAsync(
        [{ fieldName: a.field, value: a.values }],
        selectionUpdateType('Replace'),
      );
      return t('action.done.selectMarks', undefined, { field: a.field, values: a.values.join(', '), worksheet: ws.name });
    }
    case 'activate_sheet': {
      const workbook = getTableau().extensions.workbook;
      if (!workbook?.activateSheetAsync) {
        // Die Extensions API kennt keinen Sheet-Wechsel: `tableau.extensions.workbook`
        // hat in der ausgelieferten Laufzeit (1.17) nur getAllDataSourcesAsync,
        // und die Typdefinitionen kennen activateSheetAsync ebenfalls nicht.
        // Der System-Prompt bietet die Aktion deshalb nicht mehr an; der Pfad
        // bleibt für den Fall, dass Tableau sie nachliefert.
        throw new Error(t('action.error.activateSheetUnsupported'));
      }
      // Wechselt die Ansicht — die Extension wird dabei ggf. entladen, deshalb
      // ist die Rückmeldung nur noch für den Mock/Dev-Fall sichtbar.
      await workbook.activateSheetAsync(a.sheet);
      return t('action.done.activateSheet', undefined, { sheet: a.sheet });
    }
    case 'set_zone_visibility': {
      if (!dashboard.setZoneVisibilityAsync) {
        throw new Error(t('action.error.zoneUnsupported'));
      }
      // Auflösung über den Namen: Das Modell sieht im Kontext Namen, keine IDs.
      const zone = (dashboard.objects ?? []).find((o) => o.name === a.zone);
      if (!zone) {
        const available = (dashboard.objects ?? []).map((o) => `"${o.name}"`).join(', ') || t('action.error.none');
        throw new Error(t('action.error.zoneNotFound', undefined, { name: a.zone, available }));
      }
      await dashboard.setZoneVisibilityAsync({ [zone.id]: a.visible ? 'show' : 'hide' });
      return t(a.visible ? 'action.done.showZone' : 'action.done.hideZone', undefined, { zone: zone.name });
    }
  }
}
