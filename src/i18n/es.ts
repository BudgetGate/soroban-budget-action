import { ReportMessages } from './en';

export const es: Partial<ReportMessages> = {
  heading: '### 📊 Informe de Presupuesto de Recursos Soroban',
  headingWithId: '### 📊 Informe de Presupuesto de Recursos Soroban: {id}',
  footerPrefix: '*Generado por BudgetGate*',
  footerCommit: 'commit',
  footerWorkflowRun: 'ejecución del flujo',
  footerCore: 'core',
  inProgressNote: '> ⏳ Se está midiendo un commit más reciente (`{sha}`). [ejecución del flujo]({runUrl})\n\n',
  recentRunsSummary: 'Ejecuciones recientes',
  recentRunsColCommit: 'Commit',
  recentRunsColCpu: 'CPU',
  recentRunsColResult: 'Resultado',
  failedRunBody:
    '**La última ejecución falló:** soroban-budget-core salió con el código {exitCode} y no generó un informe. Cualquier informe anterior para este PR está desactualizado. Consulta la [ejecución del flujo]({runUrl}) para ver el error.',
  failedRunHint:
    '\n\n**Sugerencia:** core salió con el código 2, lo que normalmente indica un error de uso o configuración (fixture, URL de RPC o línea base incorrectos). Revisa el registro de la ejecución para ver el mensaje exacto.\n',
  skippedRunBody:
    '**Omitido:** El último commit (`{sha}`) no se midió (`skip: true`). Cualquier informe anterior para este PR está desactualizado. Consulta la [ejecución del flujo]({runUrl}).',
  skippedSummaryLine: 'Medición omitida para el commit `{sha}` (`skip: true`).',
  baselineChangedNote:
    '> **Este pull request modifica `{baselinePath}`.** Se compara con la copia de la rama base; la nueva línea base se aplicará cuando se fusione.',
  baselineAddedNote:
    '> **Este pull request añade `{baselinePath}`.** Una línea base añadida por un pull request no se utiliza hasta que se fusione.',
  baselineOtherCommitNote:
    '> **Línea base de otro commit:** no había caché para {target}, por lo que se compara con la línea base en caché más reciente (`{cachedSha}`). Los cambios entre ambos commits también aparecen en las diferencias.',
  baselineFirstRunNote:
    '> **Te damos la bienvenida a Budget Gate.** Este es el primer informe, así que aún no hay nada con qué comparar y cada función se muestra como 🆕 NEW. Es lo esperado, y la comprobación pasa.\n>\n> La línea base se guarda cuando este flujo se ejecuta en un push a `{branch}`: fusiona un pull request o haz push ahí, y los siguientes pull requests se compararán con ella.',
  baselineNoPushNote:
    '\n>\n> **Este flujo no se ejecuta en pushes a `{branch}`**, por lo que no se guardaría ninguna línea base. Añade esto a su bloque `on:`:\n>\n> ```yaml\n> push:\n>   branches: [{branch}]\n> ```',
  baselineUnknownCacheNote:
    '\n>\n> Si no es tu primera ejecución, puede que GitHub haya eliminado la línea base en caché (borra las cachés sin uso durante 7 días); el siguiente push a `{branch}` guarda una nueva.',
  baselineLostNote:
    '> **Se perdió la línea base.** Una ejecución en `{branch}` terminó bien antes, así que se guardó una línea base, pero GitHub ya no la tiene (borra las cachés sin uso durante 7 días, o se limpió). Cada función se muestra como 🆕 NEW esta vez y la comprobación pasa. El siguiente push a `{branch}` guarda una nueva línea base.',
  baselineMetaLine: 'Commit de línea base: `{commit}`, antigüedad: {ageText}.',
  baselineStaleHint: ' Sugerencia: ejecuta el flujo en la rama principal para actualizar la línea base.',
  functionChangesLine: '> **Funciones que cambian en este pull request:** {parts}.',
  functionsAdded: 'nuevas {list}',
  functionsRemoved: 'eliminadas {list}',
  functionsMore: '{n} más',
  functionsCap: '{pct}% del límite de la red',
  overrideAcceptedNote: '\n\n> Aceptado mediante la etiqueta `{label}`{by}{at}.',
  overrideBy: ' por {who}',
  overrideAt: ' el {when}',
  ageDay: '{n} día',
  ageDays: '{n} días',
  unknown: 'desconocido',
  statusName: 'Budget Gate',
  statusPassing: 'Correcto',
  statusPassingDetail: 'ninguna regresión respecto a la línea base.',
  statusRegression: 'Regresión detectada',
  statusRegressionDetail: 'una función cuesta más de lo que permite la línea base.',
  statusCheckFailed: 'Comprobación fallida',
  statusCheckFailedDetail: 'una función cuesta más de lo que permite la línea base, o una llamada falló al ejecutarse en la red.',
  statusRunFailed: 'Ejecución fallida',
  statusRunFailedDetail: 'soroban-budget-core no generó un informe.',
  statusSkipped: 'Omitido',
  statusSkippedDetail: 'este commit no se midió.',
};
