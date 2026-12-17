# closeyourit-automator

Scheduler **esclusivamente Linux** che esegue **azioni** — sessioni **Claude Code headless**
(`claude -p`, che possono invocare skill/subagenti) o **comandi shell/`cyi`** — a intervalli definiti
in un **playbook YAML**. Gira come **servizio systemd utente persistente** e fa
**heartbeat** a CloseYourIt, così l'app stessa allerta se l'automator smette di girare.

Casi d'uso tipici: triage ticket, report/digest periodici, audit/manutenzione dei repo, watchdog.

Se il turno di codice riceve sia un conflitto sia correzioni di review o staging, integra prima main e poi corregge entro il piano approvato. Verifica il risultato complessivo. Senza rilievi resta il solo intervento di integrazione (CYAU-378).

Il turno è riservato da una cartella `tick.lock` con un marcatore univoco. Su Linux il controllo
considera sia l'avvio del sistema sia quello del processo. Un vecchio file con il solo PID resta
valido finché quel processo risulta vivo. Se il turno è illeggibile, l'aggiornamento resta fermo.
Il registro del demone segnala i giri saltati per un turno già occupato.

Se il server risponde ma nessun progetto ha una coda locale, il demone segnala il blocco
`workspace-sync` al monitor e sospende anche le revisioni e i voti. Il blocco resta attivo
fino a una sincronizzazione valida con almeno una coda. Un errore di rete da solo non lo attiva.

Prima di avviare un giro sulle code sincronizzate, il demone e il comando tick verificano
l'accesso con `cyi whoami`. Se la verifica fallisce o supera 10 secondi, il monitor riceve
`ticket-access` e la macchina riprova al prossimo giro senza prendere ticket.

Se la revisione si interrompe per un problema tecnico, la macchina conserva sul server
la proposta da rivedere. Entro sette giorni una macchina anche diversa può ripartire dalla
revisione se piano, ticket, repository, ramo e commit corrispondono. La copia deve essere
pulita e senza conflitti. Le correzioni richieste hanno precedenza. La revisione del codice
e i controlli previsti dal progetto restano obbligatori. Serve un server con supporto a
`pending_review`. Le consegne precedenti a questo aggiornamento non hanno il dato salvato.

## Requisiti di sistema

- Linux `x86_64` o `arm64`, cgroup v2 e systemd `>=254` con user manager raggiungibile.
- `bubblewrap` (`bwrap`) funzionante per il confinamento delle scritture e `socat`: senza, la sandbox di Claude Code
  rifiuta di partire (`sandbox required but unavailable: ... socat not installed`) e la prova reale fallisce con `claude: exit 1`.
- D-Bus utente e Secret Service sbloccato, accessibile con `/usr/bin/secret-tool`, con la raccolta `login` già creata:
  su un server senza desktop non esiste e `install --managed` fallisce con `credential store vault non disponibile`
  (procedura nella guida pubblica, sezione Ubuntu).
- Node.js `>=20`; il bootstrap installa la toolchain verificata con `mise`.
- `claude` e `codex` (`>=0.156.1`) installati e autenticati. Codex serve anche su una macchina che rilegge con
  Claude: la rilettura di Claude gira dentro la sandbox di Codex (CYAU-222). Va installato in un percorso fidato
  (`/usr/local/bin`, `~/.local/bin`, un install di `mise`), non con `sudo npm -g` in `/usr/lib`, e senza permessi di
  scrittura per gruppo o altri: `doctor` lo controlla con la stessa risoluzione usata dalla rilettura. Il modello è fissato in `src/lib/models.ts`:
  Claude Opus 5.5 e GPT-6 Astra per ogni sessione, lavoro e rilettura, salvo un `model` esplicito nel playbook.
  Le versioni delle due CLI sono fissate nello stesso file: `update` le installa, le prova con una richiesta
  vera e, se la prova fallisce, rimette quelle di prima e lascia l'avviso sul pannello.

`bootstrap`, `install`, `doctor`, daemon e registrazione host falliscono chiuso su qualunque altro sistema.
Per ritirare una vecchia installazione Apple, segui la [procedura di dismissione](docs/decommission-macos-host.md).

## Come funziona

- Un **daemon** self-scheduling (`automator daemon`) gira in loop: ogni ~60s ricarica il playbook,
  valuta quali azioni sono "due" e le esegue in sequenza. systemd lo tiene vivo (`Restart=always`).
- Lo **stato** (ultima esecuzione per azione) vive fuori dal repo in `~/.local/state/closeyourit-automator/`;
  i **log per-azione** in `.../logs/`.
- Il **consiglio** gira a ogni giro, dopo il supporter e prima dei ticket: al massimo una fetta di un
  progetto, quando CloseYourIt ne ha una pronta. Quattro sessioni in sola lettura (Claude e Codex
  propongono, poi ognuno vota le proposte dell'altro); il server decide cosa diventa ticket. Tiene il
  lock del ciclo, così l'aggiornamento automatico non lo interrompe; se il lock è occupato salta il giro.
  Un suo errore non ferma i ticket, ma una fetta lenta li ritarda fino a circa un'ora (quattro sessioni
  da 15 minuti). Un server senza consiglio (204 o 404) non produce niente.
- Gli **orari cron sono in UTC** (prevedibile sui server).
- Codex comunica i token di ingresso (inclusa la quota in cache) e di uscita tramite gli eventi della CLI.
  Il costo è una **stima a tariffa standard**, con prezzi centralizzati in `src/lib/session-cost.ts`:
  senza prezzo noto o dati validi viene omesso. Il costo va al server, al conto del ticket e nel log;
  riletture e tester restano esclusi dal costo consegnato per entrambi i motori. Il salvataggio dei token e la pagina dei dettagli richiedono lavoro sul server.

### Commenti GitHub selezionati

Nella fase di codice, il server può inviare fino a 10 discussioni della PR oltre ai 10 rilievi della
revisione automatica. La macchina tratta i commenti come dati non fidati. Controlla se sono ancora
attuali, si ferma e chiede chiarimenti sul ticket se le richieste si contraddicono. Esegue test mirati
e lascia all’app la chiusura delle discussioni. Se la selezione è incompleta, duplicata o supera
48 KiB di JSON dopo la codifica, il tentativo non parte con una lista parziale.

### Cronologia del tentativo

Solo con `conversation_enabled: true` nella presa in carico, la macchina conserva in memoria i messaggi
visibili della sessione principale Claude o Codex. Segnala le omissioni e conserva i nomi noti degli
strumenti. Esclude istruzioni generate, ragionamento interno, argomenti e risultati degli strumenti.
Oscura i messaggi con dati riservati riconoscibili. Il filtro non può riconoscere ogni dato personale
nel testo libero.

Prima dell’esito, anche in caso di errore, invia la cronologia a
`POST /api/v1/agent_attempts/:id/conversation`. Ogni invio sostituisce il precedente per quel tentativo.
Al massimo 500 messaggi, 8.000 caratteri ciascuno e 256 KiB totali, privilegiando la parte finale.
Il server gestisce accesso e conservazione. Se l’invio fallisce, il lavoro prosegue dopo un massimo
di 5 secondi. Nessun recupero dal disco dopo un riavvio.

### Stima dei consumi Codex

Tariffe standard USD per milione di token, verificate il 23 novembre 2026 sulla
[pagina ufficiale GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra):
ingresso 10, ingresso riutilizzato 1, uscita 50. La cache è un sottoinsieme dell'ingresso:
si sottrae prima di applicare la tariffa ordinaria. Oltre 272.000 token di ingresso la fonte
indica ingresso e cache doppi e uscita a 1,5 volte. Modelli diversi non ereditano questi prezzi.
Questa è una stima comparativa: non riproduce abbonamenti, scritture della cache o tariffe del livello di servizio.

L'esecutore conserva separatamente gli eventi `turn.completed.usage` con `input_tokens`,
`cached_input_tokens` e `output_tokens`, prima del troncamento dei log e della risposta finale.
Il tentativo somma le sessioni eseguite, comprese correzioni e riprese fallite seguite da un nuovo avvio.
Se una sessione Codex non ha costo calcolabile, `cost_usd` del tentativo resta assente anche se
altre sessioni sono misurabili; `token_usage` contiene soltanto i consumi disponibili.
Il conto locale registra le sole misure note, comprese le spese dichiarate da riletture e tester:
è una spesa del ticket, distinta dal costo consegnato del modello che lavora, e non attesta completezza.
Gli eventi dei comandi e il loro output restano nel registro diagnostico fino al limite ordinario;
raggiungerlo non cancella i consumi conservati separatamente.

La verifica locale ha identificato `codex-cli 0.162.1`; le fixture degli eventi restano sintetiche:
non attestano che una ripresa reale emetta consumi incrementali anziché cumulativi della conversazione.
Per questo una ripresa senza baseline attendibile non contribuisce ai token né al costo:
il totale storico non viene mai aggiunto come nuovo consumo. Il costo del tentativo resta assente
anche se la ripresa fallisce e il successivo avvio da zero ha consumi validi.
Anche la soglia di contesto applicata al totale dell'evento è un'approssimazione se il turno contiene
più richieste. Prima di attestare il confronto completo servono una cattura controllata di avvio e
ripresa su questa versione e una prova d'integrazione con il server precedente.
Il contratto vendorizzato accetta i campi facoltativi esterni al risultato, ma non prova da solo
la ricezione HTTP. Il rilascio server deve permettere e conservare `token_usage`, mostrarlo accanto
al costo e distinguere misure parziali; solo dopo si può verificare la pagina delle lavorazioni.

## Setup

### 1. Bootstrap delle CLI (macchina nuova)

Installa la catena Node, una release stable verificata dell'Automator e Claude Code (idempotente):

```sh
sh bin/bootstrap.sh
```

Installa: `mise` → `node`/`pnpm` e `gh` (pinnati) → login GitHub nel credential store di sistema → Automator
stable privato (artifact GitHub con SHA-256 verificato) → `cyi` (`@bussolabs/closeyourit-cli`) → `claude`.
Il launcher `automator` viene creato in `~/.local/bin`;
lo script stampa anche l'istruzione esatta per rendere persistente il PATH nelle nuove shell.
Poi, per completare i tool richiesti e quelli opzionali:

```sh
automator setup --optional     # o: node bin/run.js setup --optional
automator doctor               # verifica finale
```

### 2. Build

```sh
mise exec -- pnpm install
mise exec -- pnpm build
```

### 3. Credenziali del dispositivo (una per macchina)

Una macchina ha **una sola identità**: il suo **service account** CloseYourIt. Crea il service account con lo scope
di ambienti che decidi tu — `development`/`staging`/`preview`, **mai `production`** — e conia il suo token `cyi_u_…`
reveal-once. È l'operazione sensibile: eseguila dalla CLI o dalla UI CloseYourIt; non incollare mai il valore in file
o nella chat. Il minion non può ampliarsi da solo lo scope.

L'auth di **Claude** ha due strade:

- **Credenziale dell'organizzazione** (consigliata): il proprietario la imposta una volta in CloseYourIt →
  Agenti → Credenziale Claude (chiave API Console o token `claude setup-token`). Ogni macchina **certificata** la
  scarica col proprio token host all'avvio e poi ogni cinque battiti circa, la tiene nel Secret Service e la passa
  **solo** alle sessioni Claude e alla review Claude (come `ANTHROPIC_API_KEY` o `CLAUDE_CODE_OAUTH_TOKEN`), mai a
  shell, Codex, log o consegne. Rimossa nell'app, la macchina la cancella e torna all'auth locale. Una macchina
  compromessa obbliga a ruotarla per tutte.
- **Auth locale**, usata quando l'organizzazione non ne imposta una: `claude login` come lo stesso utente che avvia
  il servizio (sessione ritrovata via `HOME`), oppure `ANTHROPIC_API_KEY` **durevole nell'ambiente del servizio** —
  un `export` nella sola shell d'installazione non raggiunge il daemon systemd.

La review Claude confinata gira con una home vuota e sceglie l'accesso nello stesso ordine (CYAU-223): credenziale
dell'organizzazione, poi un token Claude nell'ambiente del servizio, poi la sessione di `claude login`. Di
quest'ultima legge da `$CLAUDE_CONFIG_DIR/.credentials.json` (di default `~/.claude/.credentials.json`) **solo**
il token di accesso di breve durata e lo passa come `CLAUDE_CODE_OAUTH_TOKEN`: il token di rinnovo non entra mai
nella sandbox e il file non viene riscritto, così a rinnovare la sessione resta solo la macchina. `automator doctor`
fallisce quando Claude è installato e la sua review non ha un accesso valido, con o senza Codex: se dice che manca,
esegui `claude login` come l'utente del servizio; se dice che è **scaduto**, avvia `claude` una volta con
quell'utente (o rifai `claude login`) per rinnovarlo. In alternativa il proprietario imposta la credenziale
dell'organizzazione. Una review con l'accesso mancante o scaduto non parte e ne dice il motivo.

**OpenCode** (CYAU-228) **rilegge** quando CloseYourIt lo sceglie come revisore della
macchina. Usa il modello OpenRouter scelto nella pagina Automator e la **chiave OpenRouter dell'organizzazione**
(Agenti → Chiave OpenRouter, solo il proprietario): la macchina la scarica come la credenziale Claude, la tiene nel
Secret Service e la passa **solo** a OpenCode. La rilettura gira nella sandbox di Codex: nessuno
strumento, scrittura solo in una cartella temporanea, rete solo verso `openrouter.ai`, modifiche su stdin e mai
negli argomenti. OpenCode non sa obbligare il formato della risposta: un testo che non è il report atteso fa
fallire la rilettura. Si installa con `automator setup --optional` (`npm install -g opencode-ai`); senza OpenCode,
modello o chiave, una macchina che rilegge con OpenCode non prende lavoro.

OpenCode può anche **lavorare** i ticket (CYAU-288), con il motore `acp`: l'automator lo avvia con `opencode acp`
dentro la sandbox di Codex e gli parla con l'Agent Client Protocol. Il motore si accende solo quando il server
manda `work_engine: opencode` con il lavoro; per `setup` e `doctor` la macchina lo dichiara con
`AUTOMATOR_WORK_ENGINE=opencode` (rende obbligatori OpenCode e Codex). Il modello è quello che il server nomina per il
ticket, altrimenti `AUTOMATOR_OPENCODE_MODEL`; senza modello o senza chiave la sessione non parte. Sulle macchine
OpenCode usa il modello locale dei DGX Spark, senza costo a token: `AUTOMATOR_OPENCODE_BASE_URL` è l'indirizzo del
gateway (con `/v1`, es. `https://ai.example.com/v1`), `AUTOMATOR_OPENCODE_MODEL` il modello servito lì (es.
`vlm-fast`) e la chiave virtuale LiteLLM della macchina sta nel Secret Service (service
`it.closeyour.automator.opencode`, account `gateway`), mai nella unit: la si salva come utente del servizio con
`cyi secrets get AUTOMATOR_OPENCODE_API_KEY -p CYAU -e staging | secret-tool store --label 'CloseYourIt Automator' service it.closeyour.automator.opencode account gateway`.
`AUTOMATOR_OPENCODE_API_KEY` nell'ambiente, se c'è, ha la precedenza. `automator install` copia nella unit
`AUTOMATOR_WORK_ENGINE`, `AUTOMATOR_OPENCODE_BASE_URL` e `AUTOMATOR_OPENCODE_MODEL` se la shell li ha, mai la chiave;
`doctor` dice se modello e chiave ci sono. Con l'indirizzo impostato il
modello OpenRouter nominato dal server si ignora e la sandbox raggiunge solo il gateway, non OpenRouter. OpenCode è
configurato per chiedere prima di ogni azione: un comando passa dalle regole dei comandi e dagli stessi hook di
Claude, una modifica dal controllo della cartella del ticket; letture e ricerche passano, ogni altra richiesta (rete,
sottoagenti, tipi sconosciuti, richieste illeggibili) si rifiuta, e si concede sempre una volta sola. Le decisioni
finiscono nel log della lavorazione, i passi dell'agente nella conversazione del ticket. Il suo lavoro lo rilegge
Claude (o OpenCode stesso con «lo stesso motore»).

Durante `automator install --managed`, il token service account viene letto soltanto da `CLOSEYOURIT_TOKEN` e
trasferito nel Secret Service Linux; la macchina si **auto-registra** presentando quel token
(`POST /api/v1/hosts`). La registrazione trasferisce nello stesso store anche il token **Agent Host** `cyi_ah_…`
(revocabile, per coda/lease/heartbeat); non va confuso col token **Server Host** `cyi_h_…`. Revocare il service
account uccide entrambi. `~/.config/closeyourit-automator/secrets.json` conserva per retrocompatibilità il nome
storico, ma in modalità managed contiene solo host-map, URL, fingerprint e altri dati non sensibili. Nessun token
finisce nel file, nell'unit del servizio, negli argomenti dei processi o nei log.

Il **battito** si configura da solo (CYAU-220): dopo la registrazione, e a ogni avvio del servizio se manca, la
macchina risolve il progetto di `--secrets-project` col token service account (`GET /cli/v1/projects`, come `cyi`)
e scrive in `secrets.json` la sezione `heartbeat` — URL, id del progetto e monitor `automator-<host_id>`, ambiente
predefinito `production`, nessun token. Una sezione già presente non viene mai riscritta: il server lega la macchina
al primo progetto da cui riceve il battito. Se il progetto non è visibile al service account o il server non risponde
entro 15 secondi, il servizio parte comunque, scrive nel registro `heartbeat: not configured — <motivo>` e ritenta al
prossimo avvio; lo stesso avviso compare in `automator tick`.

Un **blocco** del servizio si vede sul pannello (CYAU-289): un sorvegliante in un thread separato riceve un segnale
dal ciclo ogni 10 secondi. Se il segnale manca da 5 minuti scrive il blocco in `hang.json` nello state dir e, per al
massimo 30 minuti, manda un battito ridotto con `hang.state = hung`; oltre, la macchina appare ferma come prima. Alla
ripresa, o al riavvio dopo un'uccisione, il battito successivo porta una volta sola durata e ripresa. `automator doctor`
mostra l'ultimo blocco registrato (`Last hang: …`, campo `lastHang` in `--json`) fino al riavvio successivo.

Per far vedere i log di una lavorazione a chi non ha accesso alla macchina c'è il **pacchetto di log** (CYAU-292):

```sh
automator doctor --log-bundle CYAU-292 --project CYAU
```

- Ogni riga dei log delle lavorazioni comincia con il proprio orario (`2026-11-05T10:00:00.000Z …`); `automator logs`
  li mostra come prima.
- Il pacchetto prende solo le righe degli **ultimi 30 minuti**, riga per riga: dai log del ticket
  (`<azione>-<TICKET>-<timestamp>.log`), compresi quelli del tester e della revisione con suffissi
  `<TICKET>tester` e `<TICKET>review`. Eventi di sessione e journal comune sono esclusi per non includere
  altre lavorazioni. Si leggono progressivamente solo file regolari locali, senza collegamenti simbolici o fisici.
  Restano fuori anche le righe datate dopo l'avvio della raccolta
  (un orologio corretto all'indietro). Le righe senza orario, scritte prima di questa versione, restano fuori e il
  pacchetto dice quante sono. Le righe con lo stesso orario, come uno stack trace, restano nell'ordine in cui sono
  state scritte.
- Ogni riga è ripulita prima dell'anteprima: prima i segreti (la stessa redazione dei log), poi nome della macchina,
  `machine-id`, impronta e id con cui la macchina si registra, indirizzi IPv4, IPv6 e MAC. Al loro posto restano
  segnaposto come `[HOSTNAME]` e `[IP]`.
- Il pacchetto pesa al massimo **4.000.000 byte**, intestazione compresa: oltre, restano le righe più recenti e l'intestazione dichiara il taglio. Ha
  un codice casuale (mai quello della macchina) e sta in `log-bundles/` nello state dir, leggibile solo dal proprietario.
- Il progetto è obbligatorio e deve coincidere con il prefisso del ticket: è un controllo locale, prima
  dell'anteprima, senza interrogare servizi remoti. Esistenza e autorizzazione del ticket sono controllate dal
  server all'invio. L'allegato sarà visibile a chi ha accesso agli allegati del ticket: il comando non conosce
  offline l'elenco delle persone. Verifica nella destinazione che tale accesso sia appropriato prima di confermare.
- Il comando mostra destinazione, dimensione e **contenuto completo**, poi chiede di scrivere `send`. Solo allora, e solo se il file è ancora
  identico a quello mostrato, lo allega al ticket con `cyi tickets attach`, passandogli i byte appena verificati
  su `/dev/stdin` e non un percorso che altri processi possano sostituire: il file, dopo il controllo, non viene più
  riletto. L'allegato si chiama `stdin`; il codice del pacchetto è nella sua intestazione. Qualunque altra risposta non invia
  niente. Senza un terminale, o con `--json`, il comando non invia e chiede una conferma esplicita
  (`C409-LOGBUNDLE-002`). Risposta vuota, fine input e interruzione annullano l'invio.
  Se non ci sono righe recenti valide, il comando mostra le omissioni e termina senza chiedere conferma.
  Se l'invio fallisce, il pacchetto resta nella cartella privata `log-bundles/`. Negli altri casi si cancella.
  I log originali restano sulla macchina.
- La pulizia riconosce forme di credenziali e identificativi noti, comprese chiavi private multilinea e
  frammenti di token; certificati, chiavi pubbliche e semplici trattini finali non sono trattati come chiavi private.
  Non garantisce di identificare un segreto arbitrario o un nome macchina storico non noto.
  Leggi l'intera anteprima e rifiuta se contiene dati sensibili. Le righe oltre 256 KiB e il resto della loro
  sorgente vengono omessi per non esportare continuazioni di segreti tagliati. Omissioni e raccolte vuote sono dichiarate.
  L'invio scade dopo 120 secondi: se fallisce, l'esito remoto può essere incerto; controlla il ticket prima
  di riprovare. Ogni tentativo richiede una nuova anteprima e un nuovo consenso.

### 4. Playbook

Parti da `playbook.example.yml`. Ogni azione ha `schedule` + `type` (`claude`|`codex`|`acp`|`shell`) + `run`.
Un'azione `acp` indica anche `agent` (oggi solo `opencode`), accetta `sandbox` `read-only`/`workspace-write` come
Codex e richiede sempre `containment: strong`.
La `cwd` di un playbook locale deve essere relativa, senza `..`, e risolvere alla root di un repository/worktree Git:

```yaml
version: 1
defaults:
  cwd: .
actions:
  triage:
    schedule: "every 15m"          # cron "0 8 * * *" | "every 15m" | "every day at 8am"
    type: claude
    run: "/closeyourit-ticket triaggia i ticket aperti"
    permission_mode: acceptEdits   # plan (read-only) | acceptEdits | ... (MAI bypassPermissions schedulato)
    allowed_tools: [Read, Grep, Edit, Write]
    containment: process-group  # default per azioni generiche; `strong` richiede systemd/cgroup v2 verificabile
```

Sui progetti dove il server ha acceso il supporter, a ogni giro il demone apre una sessione in sola lettura nel
checkout del progetto: risponde a un giro di domande di chiarimento, poi ricontrolla un rilascio in attesa di
andare in produzione, poi giudica i piani in attesa di approvazione. Sul rilascio legge il ticket, le modifiche,
la prova in staging e gli errori di staging che manda il server, e risponde solo «prosegui» o «fermati» con un
motivo: il suo giudizio può solo fermare il rilascio, e nel dubbio ferma. Di partenza sui piani è solo una prova:
il giudizio viene registrato e confrontato con quello della persona, e nessun piano viene approvato finché una
persona non accende l'approvazione vera sul progetto. Se la sessione fallisce o non dà un giudizio chiaro, la
macchina non manda nulla, il rilascio o il piano resta alla persona e il giro continua.

Per un worker che deve iniziare uno specifico ticket, dichiara il target esplicito su un runtime agente
(`claude` o `codex`, non `shell`). Prima di avviare il runtime, daemon e tick recuperano il dettaglio completo,
applicano Guidance/chiarimenti/limiti per lo specifico repository, acquisiscono il lease
distribuito del ticket prima di prenotare il budget, quindi lo rinnovano durante la run e lo rilasciano alla fine.
Dettaglio, label e Guidance entrano nel prompt. Il testo del ticket e dei commenti entra come materiale non
fidato, chiuso in un blocco delimitato che il contenuto non può chiudere: prima perde i caratteri invisibili
(larghezza zero, controlli di direzione, caratteri di controllo; a capo e tabulazioni restano), poi, oltre 12000
caratteri in tutto, anticipa i commenti recenti che entrano interi in 3000 caratteri, nel loro ordine.
Taglia poi la parte finale e indica fuori dal blocco quanti caratteri mancano. Un host
non registrato o un lease non attestabile bloccano il ticket in modalità fail-closed:

```yaml
actions:
  ticketworker:
    schedule: "every 15m"
    type: codex
    run: "Lavora esclusivamente il ticket autorizzato dal preflight"
    cwd: .
    sandbox: workspace-write
    containment: strong
    ticket:
      project: CYAU
      code: CYAU-34
      repository: closeyourit/closeyourit-automator # obbligatorio nel playbook locale
      estimated_cost: 0
      needs_decision: false
```

Valida e prova senza eseguire:

```sh
automator validate playbook.yml
automator tick --dry-run
automator run triage --dry-run
```

Ogni azione può dichiarare `precondition: {run: "sh bin/has-work.sh", timeout: 30}`.
Il controllo shell gira una volta per scadenza, prima del preflight e della presa in carico dalla coda,
nella cartella autorizzata e con la stessa politica, ambiente ripulito e containment delle azioni shell.
Il timeout predefinito è 30 secondi, il massimo 300. Uscita zero avvia l'azione; uscita non zero la salta
con motivo `C000-ACTION-002`, timeout con `C124-ACTION-003`. Errori di avvio (incluse uscite 126/127),
violazioni della politica e isolamento non disponibile restano errori. Il salto aggiorna la scadenza e
non rende guasto l'host. `automator list` mostra il motivo; `automator logs` include il registro separato
`<azione>-precondition-<timestamp>.log`. Il controllo shell non riceve credenziali degli agenti.

### 5. Installa il servizio

```sh
automator install --managed --playbook /percorso/assoluto/playbook.yml \
  --secrets-project CYAU --secrets-environment staging
automator status
# Linux headless (avvio senza login):
loginctl enable-linger "$USER"
```

Interruttori della macchina, spenti di default e mai accendibili dal server: si passano a `install`, che li
salva nel servizio solo con il valore `1`. `AUTOMATOR_TESTER=1` esegue le prove del piano (CYAU-329);
`AUTOMATOR_REVIEW_READS_CODE=1` fa leggere a chi rilegge una copia dei file tracciati (CYAU-328). Esempio:
`AUTOMATOR_TESTER=1 automator install --managed --skills-enabled ...`. Un `install` lanciato senza la variabile
la toglie. Su un servizio già acceso `install` non lo riavvia: poi serve
`systemctl --user restart closeyourit-automator.service`.

Rimozione: `automator uninstall`.

#### Server CloseYourIt su rete privata con Codex

Le sessioni raggiungono soltanto i siti della lista permessa: quella fissa (`closeyour.it` e sottodomini, GitHub,
npm, RubyGems) più le voci di `AUTOMATOR_SANDBOX_DOMAINS`, separate da virgole, che `install` salva nel servizio.
Ogni voce deve essere un nome o un indirizzo IPv4, eventualmente con `*.` davanti: una voce diversa — un indirizzo
IPv6, con i suoi due punti — fa fallire l'avvio delle sessioni. Codex riceve la stessa lista come siti permessi
dalla sua rete.

Con **Codex**, un server su rete privata (`10.x`, `172.16–31.x`, `192.168.x`, `100.64–127.x` e simili) non si
raggiunge **per nome**, anche se il nome è nella lista: il proxy di rete di Codex lo rifiuta. Va indicato col suo
**indirizzo IPv4** in due punti, l'indirizzo del server (`sync.apiUrl`, e `heartbeat.apiUrl` se presente, in
`~/.config/closeyourit-automator/secrets.json`) e la lista dei siti permessi:

```sh
# secrets.json: "sync": {"apiUrl": "https://192.168.1.20"}
AUTOMATOR_SANDBOX_DOMAINS=192.168.1.20 automator install --managed --playbook /percorso/assoluto/playbook.yml \
  --secrets-project CYAU --secrets-environment staging
```

- Dai al server un **indirizzo fisso**: se cambia, la configurazione smette di funzionare.
- Con HTTPS il **certificato** deve valere anche per l'indirizzo numerico, altrimenti la verifica fallisce.
- Se il server ha **solo indirizzi IPv6**, la lista non li accetta e non è provato che Codex li rispetti: dagli un
  indirizzo IPv4 privato, oppure fai lavorare Claude su quella macchina (`AUTOMATOR_WORK_ENGINE=claude`).
- Con Claude il nome funziona: il limite riguarda solo Codex.
- `localhost` (e i suoi sottodomini) fa eccezione: Codex lo lascia passare per nome, non serve cambiarlo.

`automator doctor` lo controlla: con Codex, se il nome del server porta a un indirizzo privato, avvisa e indica
la correzione esatta; se il nome non risponde entro tre secondi lo dice e prosegue (la ricerca gira in un processo
separato, interrotto alla scadenza). L'avviso non blocca la macchina.

#### PostgreSQL per i progetti Rails

Un progetto il cui `config/database.yml` sul ramo principale usa PostgreSQL riceve lavoro solo su una macchina con
PostgreSQL 17, l'utente `automator` con il permesso di creare database e l'estensione `vector` in `template1`.
Altrimenti la macchina non chiede quel lavoro e la sua pagina dice cosa manca; gli altri progetti continuano.
`automator doctor` mostra sistema, stato e comando. Lo script gira solo su Debian 13, non accetta argomenti,
installa dall'archivio Debian e crea solo ciò che manca.

Strada manuale, sempre disponibile (con i tuoi permessi di amministratore):

```sh
sudo sh ~/.local/lib/closeyourit-automator/current/assets/postgres/postgres-setup.sh
```

Strada automatica, solo se la concedi: copi lo script in una cartella di root e scrivi la regola. Il programma non
scrive mai né l'uno né l'altra; prima di ogni uso controlla proprietario, permessi, impronta e che sudo non chieda
password, e lo lancia al massimo una volta per avvio. Dopo ogni aggiornamento del programma ripeti la copia
(`automator doctor` lo segnala):

```sh
sudo install -d -o root -g root -m 0755 /opt/closeyourit-automator
sudo install -o root -g root -m 0755 ~/.local/lib/closeyourit-automator/current/assets/postgres/postgres-setup.sh \
  /opt/closeyourit-automator/postgres-setup
sudo visudo -f /etc/sudoers.d/closeyourit-automator-postgres
# una sola riga:  automator ALL=(root) NOPASSWD: /opt/closeyourit-automator/postgres-setup ""
```

## Comandi

| Comando | Cosa fa |
|---------|---------|
| `validate [playbook]` | Valida schema + schedule |
| `list [playbook]` | Azioni + stato + prossima esecuzione |
| `run <action> [--dry-run]` | Esegue una azione on-demand |
| `tick [--dry-run]` | Una iterazione (usata dal servizio) |
| `daemon [--interval N]` | Loop persistente |
| `install` / `uninstall` / `status` | Gestione servizio systemd utente |
| `doctor [--log-bundle TICKET --project PROJECT]` | Verifica le CLI necessarie; con `--log-bundle` prepara il pacchetto di log del ticket e lo allega solo dopo anteprima completa e conferma scritta |
| `setup [--dry-run] [--optional]` | Installa le CLI mancanti |
| `update [--target-version V] [--server-version V] [--migrate-service] [--skip-service-preflight] [--dry-run]` | Aggiorna atomicamente; `--migrate-service` converte esplicitamente una unit checkout legacy con journal e rollback; `--skip-service-preflight` è il recovery da controlli di avvio difettosi (aggiorna i soli byte, poi va rieseguito `update`) |
| `link [dir...] [--dry-run]` | Rileva i checkout dai remote Git e collega i progetti con corrispondenza univoca alla mappa host |
| `skill sync` | Sincronizza il bundle skill pinnato dal server e promuove `skills/current`; avvisa se il pin è fermo a una versione già superata dai tag pubblicati |
| `logs [action] [-n N]` | Log per-azione |
| `canary --sandbox-project K --decoy-project K --decoy-ticket T` | Canarino notturno: segue un ticket del Sandbox fino allo staging e approva solo dopo la prova dei permessi sull'esca. Procedura in [docs/canary.md](docs/canary.md) |

Ogni comando supporta `--json`.

## Sicurezza

- Per commenti e rapporti della sessione usa testo diretto. Per file usa la consegna controllata del bundle, che verifica e invia la stessa copia.

- GitHub CLI è un elenco chiuso, nella sessione Claude, nella policy condivisa e (per divieti) in Codex: restano
  `gh pr create|list|view|diff|checks|comment|status` e `gh run list|view`. Merge, rilasci, revisioni, `gh api`
  (anche in lettura), `gh auth`, le chiamate HTTP a GitHub e la lettura della chiave (`$GH_TOKEN`, `/proc/…/environ`)
  sono rifiutati; unione e rilascio passano solo dagli script del bundle skill. Nella sessione Claude anche comandi e
  prefissi sono un elenco chiuso (`block-indirect-exec.mjs`): un nome non elencato è rifiutato con l'elenco di
  ciò che è ammesso, e i test si lanciano col gate del bundle. La protezione di `main` su GitHub non è verificata
  da questi controlli: resta da confermare sul repository.

### Controlli Git dopo una sessione

Checkpoint, recupero e preparazione passano da `runGuardedGit`: ambiente ripulito,
configurazioni di sistema e utente escluse, hook e fsmonitor disabilitati e timeout
su ogni invocazione. La revisione condivide le costanti di protezione e di ambiente.
Le operazioni remote conservano i trasporti https, ssh e file e l'helper di credenziali
scelto dalla macchina; non riabilitano l'intera configurazione globale. Un helper
personalizzato presente solo nella configurazione globale non viene quindi usato.

Per le cartelle gestite, le directory amministrative si cercano nei repository della
macchina anziché seguire il `.git` del ticket. Una cartella o un antenato sostituito
con un link simbolico, un admin dir simbolico o i collegamenti amministrativi `gitdir`
e `commondir` simbolici fanno rifiutare il controllo. Il risultato del checkpoint o
del recupero resta sconosciuto, mai «pulito» o «pubblicato». Un `commondir` regolare
manipolato viene ripristinato dalla struttura gestita con sostituzione atomica e file
temporaneo esclusivo. La risoluzione viene rifatta anche con nuove istanze delle sonde.

I test `ticket-repo-guard` e `ticket-repo-guard-callers` usano repository sacrificabili
e programmi che scrivono soltanto marcatori; coprono configurazioni manipolate,
sostituzioni simboliche, checkpoint, recupero e operazioni ordinarie. Non dimostrano
che una sessione reale riesca a compiere quelle modifiche. Per questa prova servono
una macchina dedicata, entrambe le CLI autenticate, gli stessi profili di scrittura
del servizio, bubblewrap e contenimento systemd funzionanti. Registrare per ogni
motore versione, profilo, percorso tentato, esito della modifica e marcatore osservato;
provare separatamente comandi shell e strumenti di modifica diretta dei file.

Nel giro di correzione del 3 dicembre 2026 la prova completa con Claude e Codex non
è stata eseguita: la sessione gestita non dispone della macchina di test e vieta
l'accesso ai socket di systemd e D-Bus. La suite Vitest e il controllo dei tipi
non sono partiti perché le dipendenze locali mancano e npm non è raggiungibile nel
gate senza rete. Sono passati il controllo sintattico dei quattro file TypeScript
modificati e una prova autonoma con Node 24.11.0 sul codice sorgente: operazioni
ordinarie, configurazione ostile con controllo positivo del marcatore e sei tipi di
sostituzione simbolica, senza programmi avviati dai controlli protetti. Questa prova
non sostituisce la suite o le sessioni dei motori. Nessuno dei limiti vale come rifiuto verificato della modifica
da parte di un motore; il sospetto resta aperto fino alle prove richieste dal piano.

### Preparazione del progetto prima dell'agente

Prima di ogni avvio e ripresa, gli strumenti dichiarati nel commit base fissato vengono installati
da una copia fidata; è riconosciuto anche `.ruby-version`. L'ambiente delle sessioni, dei controlli
e della preparazione abilita esplicitamente `MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS=ruby`.
Questo vincolo riguarda la **provenienza dell'installazione**: durante la sessione mise può leggere
la versione modificata nel worktree, ma non può installarla nella propria directory in sola lettura.
Se la configurazione fidata dichiara Ruby, `mise install` ha 45 minuti invece di 5, perché Ruby
viene compilato dai sorgenti. Una modifica alle dipendenze del ticket non viene mai pubblicata nella cache fidata.

Con configurazione strumenti, `Gemfile` e `Gemfile.lock`, le gemme vengono preparate da un export
completo del commit fissato, incluse gemspec e dipendenze locali. Bundler gira con lock congelato e
configurazione ignorata, in bubblewrap e scope systemd, per al massimo dieci minuti; non eredita
credenziali, proxy o configurazioni della home. Sono visibili soltanto sorgenti esportati, scratch,
file di sistema consentiti e runtime in sola lettura. La rete dell'host è condivisa durante questa
installazione per scaricare le gemme (non c'è una lista di domini); nei controlli resta chiusa.
Annullamento e timeout terminano e verificano tutti i processi prima della pulizia.
Gli errori facoltativi delle gemme sono ripuliti e salvati accanto al run in un file
`.ruby-libraries.log`, collegato al checkpoint anche nelle riprese. Un errore di scrittura
del registro resta diagnostico e non blocca l'avvio. Dopo una preparazione Ruby riuscita,
la directory gestita `.bundle` non impedisce il riuso della cache del setup obbligatorio.

La cache persistente è in `<stateDir>/ruby-libraries`, separata per repository, commit e impronta
degli strumenti e serializzata con flock. Non viene montata nei processi del progetto. Ogni avvio
ripristina inode privati in `.bundle/gems`, con `.bundle/config` relativo: Bundler li ritrova anche
nel gate isolato con home vuota, senza ereditare variabili. `.bundle` è un output gestito, escluso
dai commit; una `.bundle` tracciata o collegata simbolicamente fa fallire la preparazione facoltativa.
Submodule e dipendenze esterne all'export non vengono recuperati dal worktree. La cache non ha
pulizia automatica. Un errore delle gemme viene ripulito e annotato, ma lascia partire la sessione;
un arresto richiesto resta invece un arresto. I requisiti del setup obbligatorio seguente non cambiano.
Quando il progetto dichiara anche un proprio `setup`, girano tutti e due e sempre in quest'ordine:
prima le gemme facoltative, poi il setup del progetto, che resta vincolante e trova `.bundle` già pronta.

La revisione base conservata nella lavorazione può dichiarare in `.closeyourit/quality-gate.yml`
(versione 1 o 2):

```yaml
setup:
  run: pnpm install --frozen-lockfile
  timeout: 300                 # secondi, massimo 3600
  network: true                # false se omesso
shared_directories:
  - node_modules
```

Senza queste dichiarazioni resta il comportamento precedente. Con `setup`, dopo l'installazione degli
strumenti e prima di ogni avvio o ripresa dell'agente, la preparazione deve riuscire. Configurazione
invalida o illeggibile, installazione fallita, isolamento assente, comando fallito e scadenza fermano
l'avvio; il motivo ripulito e limitato arriva all'errore del tentativo. Il ticket non può cambiare il
comando o aprire la rete modificando il proprio file di configurazione.

Il comando gira con ambiente minimo, home temporanea, filesystem costruito da una lista consentita,
strumenti installati in sola lettura e scrittura soltanto nella copia privata, nella home temporanea e
in `/tmp` isolato. Home dell'host, credenziali, altri ticket e socket dei servizi non sono montati.
Bubblewrap e lo scope systemd limitano accessi, memoria, CPU e durata; tutti i processi devono risultare
fermati anche dopo errore o annullamento. Servono gli stessi requisiti Linux delle sessioni fortemente
isolate, più `/usr/bin/flock` e `/usr/bin/tar`.

Le cartelle devono essere relative, senza duplicati, sovrapposizioni, traversal o metadati Git; non
possono contenere sorgenti tracciati. Vengono escluse dai commit. Una cache nello state dir contiene
soltanto preparazioni riuscite di una copia della revisione fidata, creata sotto lock esclusivo. Ogni
ticket riceve copie con inode separati (reflink quando possibile, altrimenti copia normale), mai hard
link. Il comando viene comunque eseguito privatamente dopo il ripristino, anche per produrre file
esterni alle cartelle riutilizzabili. I risultati del ticket non alimentano mai la cache.

L'attesa del lock è annullabile, senza una scadenza fissa più breve della preparazione in corso.
Un arresto richiesto durante la preparazione interrompe il tentativo senza segnalarlo come guasto,
anche nei giri di correzione. Il lock viene rilasciato soltanto dopo la pulizia del produttore.
La cache, non esposta ai comandi del progetto, viene ricontrollata tramite inventario e identità dei
file (inode, dimensione, permessi, mtime e ctime a nanosecondi), senza rileggerne tutti i contenuti.
Le impronte dei binari installati vengono memorizzate nel processo e ricalcolate quando cambia tale
identità. Le copie private e la preparazione restano necessarie a ogni avvio.

La compatibilità è prudente: comprende repository, revisione e sorgenti effettivi, istruzioni e
strumenti installati. Sono riconosciuti i lockfile alla radice `pnpm-lock.yaml`, `package-lock.json`,
`yarn.lock`, `Gemfile.lock`, `pubspec.lock`, `Cargo.lock`, `uv.lock`, `poetry.lock`, `composer.lock`,
`go.sum`. Senza uno di questi, con submodule, sorgenti diversi o file aggiuntivi fuori dalle cartelle
dichiarate, la preparazione è privata. Anche una modifica ai sorgenti senza cambio di dipendenze può
quindi rinunciare al riutilizzo. Ogni avvio ricontrolla i file reali e la presenza delle cartelle; il
registro dell'esito resta fuori dal worktree. La cache non ha ancora una pulizia automatica: lo spazio
insufficiente interrompe la preparazione con un errore, senza avviare l'agente.

- **Mai `bypassPermissions`** nelle azioni claude schedulate (non presidiate). Read-only → `permission_mode: plan`;
  scrittura → `acceptEdits` con `allowed_tools` stretti e `cwd` isolato.
- Ogni sessione Claude/Codex richiede i guardrail installati da `automator install`; `automator update` li migra
  alla nuova release e li ripristina in rollback. Un marker di generazione condiviso rende i set parziali
  fail-closed fino al commit/recovery. `CODEX_HOME` viene normalizzata e, per le installazioni gestite, i path
  effettivi e il Node dell'unità sono persistiti in `installRoot/service-runtime.json`: daemon e updater usano la
  stessa policy anche da shell con env/toolchain diverse. Il primo boot adotta automaticamente installazioni
  legacy senza marker prima di schedulare run. L'update rifiuta unit legate a un'altra root; una unit checkout
  legacy richiede il consenso `--migrate-service` prima di accedere alla rete ed è migrata con backup e journal
  recuperabile. Dopo aver validato l'intera command line `daemon` ricarica la definizione soltanto dopo la
  migrazione guardrail; anche nel caso `up-to-date` riavvia e verifica la configurazione live (inclusi config e
  CODEX_HOME), la versione col Node dell'unità e il daemon running. Le sessioni usano direttamente i path guardrail
  persistiti e la root env deve coincidere con quella derivata dall'entrypoint effettivo; le unit legacy adottano
  atomicamente questi metadata prima del restart. Override di environment/settings locali non possono quindi
  allentare hook, sandbox o rete. Questi controlli girano col binario già installato: quando rifiutano indicano
  anche il rimedio, e `automator update --skip-service-preflight` aggiorna i soli byte gestiti senza interrogare
  né mutare il servizio — un difetto nei controlli si corregge quindi con un secondo `automator update` (che gira
  dal codice nuovo e riconcilia guardrail e daemon), non disinstallando e reinstallando a mano.
- Il timer del servizio gestito verifica anche `cyi` (CYAU-380). Aggiorna solo lo shim di
  `npm:@bussolabs/closeyourit-cli` installato con mise globale e selettore `latest`, quando la
  versione attiva è inferiore a quella stabile prevista dalla release. Lascia intatte le altre
  installazioni e le versioni esplicite. Dopo il cambio controlla `cyi --version`. Se il comando
  fallisce o indica una versione inattesa, tenta di fissare la versione precedente e segnala
  l'esito nel battito. Il ripristino esplicito sospende gli aggiornamenti di cyi fino al ritorno a `latest`.
- L'aggiornamento non si lancia più a mano: `install --managed` installa accanto al daemon il timer utente
  `closeyourit-automator-update.timer` (ogni ora, con ritardo sparpagliato e `Persistent=true`, così una macchina
  spenta recupera l'occasione persa), e `uninstall` lo rimuove. Ogni `update` sano su unit gestita lo riconcilia
  leggendo l'ambiente dall'unit reale del daemon — senza, le macchine già installate resterebbero senza timer. Il gate «macchina libera» sta nel comando, non nel
  timer: `update` prende il lock del ciclo per tutta la sua durata — se è già detenuto esce `busy` con exit 0 senza
  toccare rete né byte, e finché lo detiene nessun giro nuovo può partire, quindi il riavvio del servizio non può
  interrompere una lavorazione. Fail-closed: un lock non verificabile rimanda l'aggiornamento. Ne restano fuori
  `--dry-run` e `--skip-service-preflight`, che non riavviano nulla — e il secondo resta la via di recovery se a
  essere difettoso fosse questo gate. L'esito di un aggiornamento non riuscito resta in `update-outcome.json`
  nello state dir e viaggia nel battito come `last_stops`, così su CloseYourIt si vede che c'è da intervenire
  senza entrare nel server; un aggiornamento riuscito lo cancella.
- Gli agenti non ricevono un tool shell: Claude usa una allowlist di tool file e Codex nega `Bash` con un hook
  CLI autoritativo. I launcher sono risolti sul PATH del servizio prima di applicare `env.vars` e pin-nati per
  path canonico + SHA-256 durante il processo; cwd assolute o con traversal sono rifiutate, salvo directory host
  sincronizzate e autorizzate localmente.
- Le azioni shell usano una policy fail-closed: espansioni e substitution dinamiche non sono ammesse; `git push`
  accetta soltanto il token letterale `git` e un singolo refspec `ticket/…` senza force, mapping o wrapper.
- I segreti del vault sono gestiti per allowlist, nel wrapper e nell'hook della sessione: `cyi run` passa solo con
  un ambiente letterale fra `development|dev|test|staging` — ogni altro valore, id opaco o espansione compresi, è
  rifiutato — e della famiglia `cyi secrets` restano ammessi solo `list` e `assets list`, che non stampano valori
  (`sync` e `assets download` non hanno nemmeno un flag ambiente: toccherebbero la produzione senza nominarla).
  Osservabilità di produzione e altri comandi `cyi` non sono toccati; il provider di secret ritirato è vietato
  ovunque. La rete è deterministica e precede il gate server-side, non lo sostituisce.
- Timeout e annullamento terminano l'intero process group con `SIGTERM`→`SIGKILL`; stdout/stderr vengono sempre
  drenati ma limitati a 1 MiB nei risultati e nei log. Il default `containment: process-group` resta disponibile
  per azioni generiche, ma un discendente che chiama `setsid`/`setpgid` può uscire dal PGID. Ticket e azioni skill
  devono invece dichiarare `containment: strong`: sono eseguiti in una scope systemd/cgroup v2, segnalata per
  identità unit (non PID) e considerata conclusa soltanto a `cgroup.procs` vuoto. Se il backend non è disponibile
  l'azione è rifiutata prima dello spawn (`C412-EXEC-005`), senza downgrade silenzioso.
  Le sonde systemd sono asincrone; se la verifica finale supera la deadline, la sola azione resta fail-closed e
  ritenta KILL+verifica entro una seconda deadline assoluta, senza abbattere globalmente il daemon. Una bonifica
  provata soltanto dopo la prima deadline resta comunque un failure `C500-EXEC-006`; se nemmeno la deadline
  assoluta produce una prova, termina con lo stesso errore invece di impedire indefinitamente lo shutdown. Il
  polling usa backoff fino a 500 ms per non creare una tempesta di subprocess nel percorso di errore.
- Un ticket già chiuso o risolto (anche a mano, mentre era in coda) non viene lavorato: il preflight legge lo
  stato canonico del ticket, non l'etichetta. Ogni tentativo viene contato per ticket in
  `<stateDir>/ticket-attempts/`; dopo `AUTOMATOR_MAX_TICKET_ATTEMPTS` tentativi consecutivi sulla stessa fase
  (default 5) il ticket non viene più reclamato, la sospensione è commentata sul ticket una sola volta e il
  candidato viene differito lato server. Un avanzamento di fase azzera il conteggio; la spesa storica resta e
  si legge con `automator activity`. Il contatore è host-scoped: con più host sullo stesso progetto la soglia
  vale per macchina, finché la coda non espone un contatore server-side. Il file è scritto con fsync prima del
  rename e della cartella dopo, così un blackout lascia il conteggio vecchio o quello nuovo, mai un file vuoto.
  Un conteggio illeggibile ferma il ticket con un solo commento sul ticket: lo sblocca «Riprova», che mette il
  file da parte (`<file>.corrupt-<stamp>`) e fa ripartire il conteggio da uno; la spesa già registrata resta
  solo nel file messo da parte. `automator activity` lo mostra come «conteggio illeggibile».
- Le **immagini allegate** al ticket arrivano all'agente (CYAU-298); quelle dei commenti restano fuori. Prima di
  ogni sessione la macchina le scarica con la chiave del service account in una cartella di quella sola sessione,
  `.closeyourit-images/<ticket>.<pid>.<casuale>/` nella cartella di lavoro (il worktree per chi scrive, la copia
  del progetto per chi legge). Il nome è nell'elenco gestito dei file ignorati, la revisione lo salta, e la
  cartella si cancella a fine azione in ogni caso; quello che resta dopo un arresto lo toglie la preparazione
  successiva (stesso ticket, o processo che non c'è più). Ogni file passa prima da una cartella privata fuori
  dallo spazio dell'agente: tipo dichiarato dall'elenco e dallo scaricamento, primi byte e peso reale si
  controllano lì, e solo un'immagine vera viene spostata. Solo PNG, JPEG, GIF e WebP (SVG escluso), al massimo 10
  immagini da 5 MB e 25 MB in tutto, contati sui byte arrivati. Il messaggio di avvio elenca i file, dice quante
  immagini sono rimaste fuori e perché, e dichiara non fidato ciò che mostrano. Un errore non ferma la sessione.
- Un **limite di quota** di Claude o Codex è una pausa, non un fallimento (CYAU-275). L'ora di ripresa si legge
  esclusivamente dallo stesso errore strutturato del motore (30 minuti se manca o non è utilizzabile), mai
  dal testo del ticket, dai risultati degli strumenti o dai log mescolati (CYAU-317). Sono riconosciuti
  `result` con `is_error: true` di Claude e `error.message`/`turn.failed.error.message` di Codex; eventi
  annidati, testo libero e JSON malformato non attivano pause. Il segnale viene conservato separatamente
  prima del troncamento dei log e della sostituzione del risultato finale, anche senza conversazione salvata,
  nelle riprese e nelle revisioni del risultato o del codice. Formati sconosciuti restano guasti ordinari.
  Anche `resets_in_seconds` e `resets_at` nel corpo API incluso nel messaggio d'errore sono utilizzabili.
  Un errore transitorio Codex seguito da uscita zero e risultato valido non attiva una pausa.
  La macchina mette in pausa quel motore in `<stateDir>/quota-pause.json`
  fino al reset; il tentativo contato alla presa in carico viene restituito, fino a 3 pause consecutive sulla
  stessa fase, poi conta come ogni fallimento. Prima di chiedere lavoro la macchina controlla la pausa e la
  quota rimasta (Claude dal servizio d'uso del suo login, Codex da `codex app-server`): sotto il 10% in una
  finestra non chiede lavoro fino al reset. Se la lettura della quota non riesce, si lavora comunque. Il battito
  manda la quota in `agent_quota`; il server la ignora finché non la conosce, e l'attempt resta chiuso come
  interrotto finché il server non accetta uno stato «in pausa fino a».
- Una **rilettura che non dà un verdetto per colpa della macchina** non è una bocciatura del lavoro (CYAU-335,
  `src/lib/review-fault.ts`). Quota del revisore esaurita, processo del revisore caduto o in timeout, diff non
  acquisibile da Git, accesso scaduto, rapporto che nomina un altro diff: la rilettura viene ritentata UNA volta
  dopo 30 secondi — solo per i guasti che un secondo tentativo può battere, quindi non per la quota, non per un
  accesso revocato e non per un revisore assente — e poi la consegna si FERMA. Niente arriva al server come
  `review: unavailable`: il motivo va sul tentativo (che riapre subito la fase in coda) e il tentativo contato
  alla presa in carico viene restituito, con lo stesso tetto di 3 delle pause di quota. Una quota esaurita mette
  in pausa quel motore fino al reset, così al giro dopo la rilettura aspetta davvero invece di girare a vuoto.
  I motivi che dipendono dal LAVORO — diff vuoto, file non tracciati, `.gitignore` non tracciato che può
  nascondere sorgenti, submodule sporco — continuano ad arrivare al server come prima: nessun ritentativo li
  cambia e solo chi ha scritto il codice li può togliere. Resta aperto lato server: lo stato `failed` è ancora
  contato dal tetto dei tentativi della fase, quindi due guasti tecnici di fila fermano comunque la lavorazione.
- Un **disaccordo fra i due motori** su un rilievo del giro precedente lo decide un **terzo motore**, non una
  persona (CYAU-336, `src/lib/review-arbitration.ts`). Il terzo motore è quello che non ha né scritto né riletto
  (prima quello che il server dichiara per il supporto, se è un terzo) e gira nella sessione chiusa in sola
  lettura del supporter, dentro il worktree del ticket: riceve come dati non fidati le due posizioni **e il diff
  mascherato che ha letto il revisore** — OpenCode arbitra senza alcuno strumento, quindi senza il diff nel prompt
  deciderebbe senza vedere il codice — e decide rilievo per rilievo. Oltre 256 KB il diff viene troncato e
  l'arbitro lo sa: se non vede quello che gli serve deve chiedere una persona. Se dà ragione all'implementatore il rilievo non blocca più e la consegna prosegue; se dà
  ragione al revisore il rilievo resta bloccante con il motivo dell'arbitrato attaccato, che il tentativo
  successivo legge. La decisione e il suo motivo viaggiano nel riassunto della rilettura consegnato al server.
  Restano a una persona, con lo stesso riassunto di prima: i disaccordi che toccano **soldi, segreti o
  cancellazione di dati** (il vocabolario riservato del server, `Agents::Supporters::ReservedTopics`), quelli
  che il terzo motore non sa decidere o non decide affatto, e ogni arbitrato impossibile — nessun terzo motore
  sulla macchina, sessione fallita, risposta fuori formato. L'arbitro può solo togliere un rilievo confermato
  del giro precedente: i rilievi del giro corrente non li vede e non li tocca.
- Il battito manda anche il **nome attuale della macchina** in `hostname` (CYAU-304), letto a ogni invio: una
  macchina rinominata lo comunica al battito successivo, senza riavviare il servizio né registrarsi di nuovo. Un
  nome vuoto o illeggibile non viene mandato. Il battito ridotto inviato mentre il servizio è bloccato non lo
  porta. Il server lo ignora finché non lo conosce: il nome sul pannello si aggiorna solo quando il server lo salva.
- Mentre il quality gate gira, la cartella di lavoro è dichiarata **in uso**: `closeyourit-busy.json` viene scritto
  nella directory amministrativa Git della cartella (`.git/` in un checkout, il gitdir puntato in un worktree
  collegato) con pid, ora d'inizio e ticket, e rimosso alla fine — anche se la verifica fallisce, va in timeout o
  viene annullata. Chi fa pulizia (skill `closeyourit-repo-hygiene`) lo legge e salta quelle cartelle: «ramo già
  integrato» non vuol dire «nessuno ci sta lavorando adesso». Il marcatore informa e basta: non blocca comandi, e
  se non è scrivibile il gate gira comunque. Vale come ASSENTE quando il suo processo non esiste più — o quel pid
  appartiene ormai a un altro processo, riconosciuto dall'identità d'avvio — così un crash non blocca la cartella
  per sempre. Non vive mai nella working tree: la review rifiuta i file non tracciati e `git add -A` non deve
  poterlo stagiare. Un marcatore ancora vivo non viene sostituito e ognuno rilascia soltanto la propria
  marcatura (pid + ora d'inizio): con due lavori sulla stessa cartella, la fine del secondo non la fa risultare
  libera mentre il primo continua. `automator gate --ticket <TICKET>` dichiara il ticket anche nell'uso manuale.
- I repository con `.closeyourit/quality-gate.yml` **versione 2** separano il feedback locale dalla verifica
  autorevole: `checks` resta il gate rapido eseguito nel worktree; `remote.provider: github` dichiara i nomi
  esatti dei check richiesti, timeout e polling. La policy remota viene letta dal ref base fidato, mai dal branch
  proposto. In skill-mode l’Autopilot apre o ripristina una PR draft; l’Automator attesta repository, branch e
  HEAD locale/remoto, aspetta la CI, avvia la cross-review, riattesta lo SHA, rende pronta la PR e soltanto dopo
  consegna il risultato al server. Rosso, check mancante, timeout, push concorrente o risposta GitHub illeggibile
  non avanzano né PR né ticket.
- **Prova di regressione per i bug** (CYAU-294). Per i ticket gestiti dal server, il progetto può
  aggiungere a `.closeyourit/quality-gate.yml` (versione 1 o 2) la sezione seguente sulla base fidata.
  In questo repository la policy installata la richiede. Gli altri progetti senza sezione restano invariati.

  ```yaml
  regression_proof:
    run: pnpm vitest run
    patterns: ["test/**/*.test.ts"]
    timeout: 900
  ```

  Sono supportati Vitest e RSpec (`bundle exec rspec` con `patterns: ["spec/**/*_spec.rb"]`).
  Il timeout è per singola esecuzione e, se omesso, si usa quello dei controlli di qualità.
  Servono Linux con isolamento forte, runtime installati e dipendenze preparate in `node_modules` o
  `.bundle/gems`. La prova usa il reporter JSON senza rete, con dipendenze in sola lettura.
  Prima della revisione la macchina copia i file di test **aggiunti** dal ramo sulla base comune.
  Ogni caso selezionato deve fallire per asserzione due volte sulla base e passare due volte sul
  commit proposto, ogni volta in una copia pulita. Un test aggiunto solo a un file esistente non basta.
  Un test mancante o verde sulla base, oppure rosso sulla correzione, torna all’agente entro il budget
  di correzione. Errori di avvio, timeout, risultati incoerenti e cambio di commit fermano la consegna.
  La macchina registra il controllo superato in `work_report.tests` con il commit misurato.
- **Prova su telefono simulato** (CYAU-295). Un progetto mobile la attiva con una sezione facoltativa `emulator`
  in `.closeyourit/quality-gate.yml` (versione 1 o 2), letta come `remote` solo dal ref base fidato: un ramo di
  lavoro che la toglie non la spegne.

  ```yaml
  emulator:
    platform: android            # unico valore ammesso
    app_id: it.example.app       # application id da aprire
    build: flutter build apk --debug
    artifact: build/app/outputs/flutter-apk/app-debug.apk   # relativo al worktree
    avd: closeyourit             # AVD da avviare (default closeyourit)
    required: false              # default: senza SDK o emulatore la prova si salta e la consegna prosegue
    network: false               # default: la costruzione gira senza rete; true se scarica dipendenze (Gradle, pub)
    build_timeout: 1800          # secondi, max 3600
    boot_timeout: 300            # secondi, max 900
    observe: 15                  # secondi in cui l'app deve restare aperta, max 120
  ```

  Dopo la sessione dell'agente e la verifica della CI, prima della cross-review, la macchina costruisce l'app
  negli stessi limiti delle sessioni: uno scope systemd come le azioni `containment: strong` (metà della memoria
  e metà dei processori della macchina, tutto il gruppo spento al timeout) e dentro bubblewrap con il filesystem
  in sola lettura, scrittura solo nel worktree e in `<stateDir>/emulator-build/<ticket>`, nessuna credenziale
  gestita nell'ambiente, nascosti i percorsi negati alle sessioni (`~/.config/gh`, config dell'Automator, home
  di Claude e Codex, keyring, socket di systemd/D-Bus/Docker/Incus) più `~/.config`, `~/.ssh`, `~/.gnupg`,
  `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.aws`, `~/.docker`, `~/.kube` e le cartelle di stato, config
  e dati dell'Automator (gli altri worktree compresi). La rete è chiusa salvo `network: true`, che vale solo
  letto dal ramo base. Poi avvia un emulatore senza finestra sulla porta 5584 (`-read-only`, un solo emulatore
  per macchina con `<stateDir>/emulator.lock`), installa e apre l'app, legge `logcat` e scatta una foto dello
  schermo; emulatore e processi si spengono anche dopo errore, timeout o annullamento. La foto viene allegata al
  ticket con `cyi tickets attach` (nome `emulatore-<sha>.png`, mai due volte per lo stesso commit) e un commento
  riporta l'esito. Un crash, o una costruzione che esce con errore, rimanda il lavoro all'agente nel limite dei
  giri. Una prova superata vale solo con la foto: se la foto non arriva, o il ticket la rifiuta, la consegna si
  ferma e riprova al giro dopo; lo stesso se l'emulatore è occupato da un altro ticket per oltre 45 minuti. Se
  la macchina non può fare la prova (avvio lento, strumenti o comando di costruzione assenti, file prodotto
  mancante, contenimento non disponibile) la prova è «non disponibile», mai un crash: di default la consegna
  prosegue e lo scrive sul ticket; con `required: true` la consegna si ferma. Un crash la ferma in ogni caso.
  Sulla macchina servono `/dev/kvm` leggibile e scrivibile dall'utente del servizio, `/usr/bin/bwrap`, systemd
  ≥ 254 con cgroup v2 e il gestore utente raggiungibile (come per `containment: strong`), l'Android SDK con
  `emulator` e `platform-tools` (da `ANDROID_SDK_ROOT`/`ANDROID_HOME` o dal PATH del servizio), un AVD con il
  nome dichiarato e la toolchain della costruzione già installata fuori dalle cartelle nascoste (la cache di
  Gradle e pub viene scaricata in `<stateDir>/emulator-build`). Il battito dichiara `android-emulator` (presente
  solo con KVM) e `adb`, entrambi non obbligatori, chiedendo la loro versione una sola volta per binario: dal
  pannello si vede quali macchine possono fare la prova. Un Automator più
  vecchio rifiuta il file con la nuova sezione e ferma il ticket: meglio fermarsi che saltare una prova
  richiesta.
- Il tetto di lavorazioni in parallelo (`limits.max_parallel`) vale anche con **un solo progetto in coda**: in
  skill-mode il dispatch chiede lavoro con la presa in carico atomica (`POST /api/v1/ticket_queue/next_claim`),
  dove il server sceglie il candidato e prende il lease nella stessa transazione. Richieste concorrenti sulla
  stessa coda ottengono così ticket diversi, invece di rileggere la stessa testa e trovarla già presa. Una coda
  può fornire fino a `max_parallel` prese in carico per giro: gli slot si riempiono, ma il giro resta finito e
  la continuazione la riaccoda il server. Senza canale sync o in prompt-mode resta il percorso in due passi:
  snapshot della testa, poi claim, una lavorazione per coda per giro.
- Da lì il lease arriva **prima** dei gate locali, con due conseguenze operative. Ogni stop del preflight
  restituisce subito il lease (il ticket non resta occupato fino alla scadenza) ma **non** lo rimette in coda:
  la presa in carico ha già marcato la fase come avviata lato server, e a riaprirla è il recupero delle fasi
  interrotte — il planner fa eccezione, non avendo un avvio dedicato torna proposto da solo. Per questo una coda
  che consegna un ticket non lavorabile **si chiude fino al giro dopo**, invece di farsene dare un altro: senza,
  il planner verrebbe ripreso subito e ogni ripresa aprirebbe un tentativo in più. Per lo stesso motivo un host
  che non può eseguire la coda (bundle skill assente, write-confinement non attestato) **non chiede lavoro
  affatto**: la richiesta stessa brucerebbe un ticket a ogni giro. Il rilascio è del dispatch, che ha preso il
  ticket, finché il preflight non dichiara di aver adottato il lease (`queueClaimAdopted`).
- Ogni lavorazione della coda ha il proprio file di log (`<azione>-<TICKET>-<timestamp>.log`): la stessa azione
  gira più volte nello stesso giro e senza il codice ticket nel nome i registri si mescolerebbero.
- Secret statici nel vault CloseYourIt; credenziali device nel Secret Service; file locale solo non sensibile.
- Il PATH del servizio è esplicito (shim mise) — vedi `CLAUDE.md` per i gotcha operativi.

## Sviluppo

Il riallineamento del ramo ticket protegge anche i file nuovi ignorati da Git: prima di avanzare, ricombinare
o recuperare la copia remota confronta i loro nomi con i percorsi remoti e quelli intermedi della storia locale.
Una collisione, anche fra file e cartelle, o una lettura fallita ferma il tentativo indicando il motivo.
I file estranei restano al loro posto e consentono di proseguire. Le cartelle non tracciate vengono elencate
senza espandere tutte le dipendenze installate; si ispezionano soltanto quelle che contengono percorsi coinvolti.
Condividere una cartella non basta a bloccare il lavoro se i file hanno nomi diversi.
In caso di conflitto, i commit locali vengono
conservati in un riferimento di backup prima del reset alla copia remota, soltanto dopo un abort riuscito e
una nuova verifica. Se l'abort fallisce, non viene eseguito il reset e lo stato parziale richiede ispezione.

La consegna concede **120 secondi per singola operazione di rete**: push, ricerca e apertura della PR,
lettura e aggiunta del collegamento sul ticket. Il runner mantiene 15 secondi come default per comandi
locali e invia SIGTERM alla scadenza. Le operazioni sono sincrone: le attese si sommano e possono
ritardare heartbeat e rinnovi dei lease oltre due minuti complessivi. Un timeout resta un errore
temporaneo; la ripresa usa i checkpoint e ricerca la PR esistente anche se la creazione remota è
riuscita prima della scadenza, evitando di aprirne una seconda.

```sh
mise exec -- pnpm test     # vitest + coverage (gate ≥90% line/branch)
mise exec -- pnpm lint     # tsc --noEmit
mise exec -- pnpm build
# E2E multi-host opt-in: Rails test + CLI locali + due daemon + remote Git temporaneo
CLOSEYOURIT_RAILS_ROOT=/path/to/closeyourit-rails mise exec -- pnpm test:e2e:multi-host
```

## Coworkers VM pilot

The isolated Coworkers experiment is documented in
[prototypes/coworkers/README.md](prototypes/coworkers/README.md). Its optional
[AX41 browser pilot](prototypes/coworkers/pilot/README.md) is provisioned only by
manual GitHub Actions dispatch after dedicated SSH authorization. It is separate
from this daemon's installation and is not enabled by normal CI or deployment.

## Security boundaries for skill sessions (CYRA-989)

The host binds the release helper exception to the current production closer,
ticket code, authorized checkout and server-assigned tag/SHA through per-session
hook settings. Authority expires at the action timeout and cannot be supplied
through playbook JSON or model output. Missing assignments fail closed. A helper
from the pinned bundle does not grant production authority to another phase.
Claude read phases deny checkout writes including Bash; Codex read phases mark
their workspace read-only in the effective permission profile.

Upgrade the skill bundle together with these guardrails. Quality gates require
`/usr/bin/bwrap` and preinstalled mise runtimes and dependencies. Their inner
sandbox has no network, session credentials or host home directory. Checks
requiring an external service belong in a dedicated CI job. A missing sandbox
fails the gate.

Cross-review resolves trusted mise launchers to the installed runtime before
confinement. Native Claude and Codex binaries are executed directly; official
Codex npm wrappers resolve to their platform binary. Ownership, permissions and
checkout exclusion are checked again on the resolved path. Unsupported or
untrusted installations fail closed.

Reviewer profiles expose only minimal system files, exact runtime files and the
isolated review directory. Codex selects the named profile without the legacy
`--sandbox` override. Claude runs inside Codex's OS sandbox with the network proxy
enabled and only the Anthropic/Claude domain allowlist. Offline smoke tests use
the same runtime resolver and verify that a file outside the allowlist cannot be
read; authenticated provider smoke remains an explicit opt-in check.
