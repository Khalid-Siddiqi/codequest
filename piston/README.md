# Piston compiler server

The exam website never runs student code itself. The `compile` and `evaluate` Edge Functions send
the code to **Piston**, an open-source sandboxed code runner that you host. This folder contains
everything needed to run it.

> **Use a separate Linux machine for real exams.** An office or lab PC/laptop running Docker Desktop
> is fine for trying the system out or for a small class, but not for a full lab of 60 students.

## 1. Requirements

| | For ~60 students |
| --- | --- |
| Machine | Linux server or cloud VM (Ubuntu 22.04/24.04 recommended) |
| CPU / RAM | 6–8 cores, 8–16 GB RAM |
| Disk | 20 GB free (the gcc package alone is ~2.8 GB) |
| Software | Docker Engine + Docker Compose plugin |
| Network | Outbound internet only (no inbound ports need to be opened, see step 4) |

Piston must run with `privileged: true` (already set in `docker-compose.yml`); its own sandbox
(isolate) needs it. Run nothing else important on this machine.

## 2. Start Piston

Copy this `piston/` folder to the server, then:

```bash
cd piston
docker compose up -d
```

Install gcc **once** (C and C++). This downloads ~2.8 GB and takes a few minutes:

```bash
curl -X POST http://127.0.0.1:2000/api/v2/packages \
  -H 'Content-Type: application/json' \
  -d '{"language":"gcc","version":"10.2.0"}'
```

For **Python** exams, also install Python once (~100 MB):

```bash
curl -X POST http://127.0.0.1:2000/api/v2/packages \
  -H 'Content-Type: application/json' \
  -d '{"language":"python","version":"3.10.0"}'
```

The packages are stored in the Docker volume `piston_packages`, so they survive restarts and updates.

## 3. Check it works

```bash
curl http://127.0.0.1:2000/api/v2/runtimes          # must list c and c++ (gcc 10.2.0), and python if installed

curl -X POST http://127.0.0.1:2000/api/v2/execute \
  -H 'Content-Type: application/json' \
  -d '{"language":"c","version":"*","files":[{"name":"main.c","content":"#include <stdio.h>\nint main(){int a,b;scanf(\"%d %d\",&a,&b);printf(\"%d\\n\",a+b);return 0;}"}],"stdin":"2 3"}'
# -> "run":{"stdout":"5\n", ... "code":0}
```

Compiler facts (gcc 10.2.0): C is compiled as C11 and C++ as C++17; the standard chosen in the
website's Settings page does **not** apply to Piston. **Settings → Compiler connection check**
shows what is actually used.

## 4. Make it reachable from Supabase, securely

Supabase's Edge Functions run in the cloud and must reach Piston over the internet. **Piston has
no login of its own: never open port 2000 to the internet.** `docker-compose.yml` binds it to
`127.0.0.1` only. Publish it through a **Cloudflare Tunnel** guarded by a **Cloudflare Access
service token** (free plan, needs a domain on Cloudflare):

1. Cloudflare dashboard → **Zero Trust → Networks → Tunnels → Create a tunnel** (type
   *Cloudflared*). Copy the tunnel token and run the connector on the Piston server:
   ```bash
   docker run -d --name cloudflared --restart unless-stopped --network host \
     cloudflare/cloudflared:latest tunnel --no-autoupdate run --token <TUNNEL_TOKEN>
   ```
   In the tunnel, add a **public hostname** such as `piston.your-domain.com` → service
   `http://localhost:2000`.
2. **Zero Trust → Access → Service Auth → Service Tokens → Create service token.** Copy the
   *Client ID* and *Client Secret* (the secret is shown only once).
3. **Zero Trust → Access → Applications → Add an application → Self-hosted** for
   `piston.your-domain.com`, with one policy: action **Service Auth**, include **Service Token** =
   the token from step 2. Requests without that token are now rejected by Cloudflare.
4. Check from any computer that the protection works: `curl https://piston.your-domain.com/api/v2/runtimes`
   must be **refused** (403 / login page), and the same request with the headers
   `CF-Access-Client-Id` and `CF-Access-Client-Secret` must return the runtime list.

*No domain on Cloudflare?* Any HTTPS reverse proxy that demands a secret header works too: set
`PISTON_AUTH_TOKEN` (and `PISTON_AUTH_HEADER` if the header is not `Authorization: Bearer …`).

## 5. Point the website at it

From the project folder (where you ran `npx supabase link`):

```bash
npx supabase secrets set COMPILER_PROVIDER=piston \
  PISTON_URL=https://piston.your-domain.com \
  CF_ACCESS_CLIENT_ID=<client id> CF_ACCESS_CLIENT_SECRET=<client secret>
```

These secrets live only in Supabase, never in the website code or in Git. No redeploy is needed.
Then open **Settings → Compiler connection check** in the admin panel; it must report
`gcc 10.2.0 (Piston)`.

Optional limits (also secrets): `PISTON_MAX_RUN_TIMEOUT_MS` (default 3000) and
`PISTON_COMPILE_TIMEOUT_MS` (default 10000). They must not exceed `PISTON_RUN_TIMEOUT` /
`PISTON_COMPILE_TIMEOUT` in `docker-compose.yml`, or Piston rejects the request.

## 6. Capacity

* A student can run code at most once every 3 seconds; 60 students usually produce 1–3 runs per
  second. Most of the cost is compiling: roughly 0.2–1.5 s for C and 1–4 s for C++ (iostream).
* `PISTON_MAX_CONCURRENT_JOBS=16` caps parallel runs; extra requests wait in line instead of
  failing. On a 6–8 core server that keeps a busy lab responsive.
* These numbers come from single-user testing, **not** from a real 60-student session. Before the
  first real exam, run a practice exam with a class and watch `docker stats` on the server.
* **Results → Run hidden tests** runs every hidden test for every answer
  (`students × questions × tests`). Start it after the exam, not during it.

## 7. Notes for Windows / Docker Desktop (trials only)

* Keep packages in the **named volume** as in `docker-compose.yml`. With the packages in a
  Windows folder (bind mount), C++ compiles took over 10 seconds and timed out.
* Docker Desktop uses a lot of memory. On a 16 GB laptop, close other heavy programs, and do not
  run the local Supabase stack at the same time as a class.
* A laptop that sleeps, restarts or changes network ends every running compile. Use a real server
  for exams.

## 8. Maintenance

```bash
docker compose logs -f piston      # watch requests / errors
docker compose restart piston      # restart (packages are kept)
docker compose pull && docker compose up -d   # update Piston
```

## Python data-science quizzes (pandas / scikit-learn)

Piston's python 3.12.0 package ships numpy, scipy and pandas. For the AI quiz we pinned these versions (they load about 25% faster than the newest ones, and pandas 2.1.4 has a pd.cut bug, so use 2.2.3):

```bash
docker exec piston_api /piston/packages/python/3.12.0/bin/python3 -m pip install --no-cache-dir numpy==1.26.4 scipy==1.11.4 pandas==2.2.3 scikit-learn==1.5.2 matplotlib==3.8.4 contourpy==1.2.1 seaborn==0.13.2 python-dateutil==2.8.2
```

We also copied a `sitecustomize.py` into `/piston/packages/python/3.12.0/lib/python3.12/site-packages/`. It sets `OPENBLAS_NUM_THREADS`, `OMP_NUM_THREADS`, `MKL_NUM_THREADS` and `NUMEXPR_NUM_THREADS` to 1, `MPLBACKEND=Agg` and `MPLCONFIGDIR=/tmp`. Without it, numpy starts one thread per CPU core and uses up the CPU-time limit almost at once. Both changes are stored in the `piston_packages` volume and survive restarts. Repeat them if the python package is ever reinstalled.

Importing pandas and scikit-learn takes about 1 s of CPU (about 2 s for a Run on the website). For safety:

- `PISTON_RUN_TIMEOUT` and `PISTON_RUN_CPU_TIME` are 15000 in docker-compose.yml.
- The Supabase secret `PISTON_MAX_RUN_TIMEOUT_MS` is 15000.
- Each such question has a time limit of 10 s and a memory limit of 262144 KB (a full solution uses about 120 MB).

C and C++ questions keep their own 2 s limits.

 lets 8 runs execute at once while the rest queue, which keeps the PC usable. In testing, 21 full solutions submitted at the same moment all finished within 8.4 s, using under 0.5 GB of RAM.

Data files: every Python run also gets the files listed in `supabase/functions/_shared/datafiles.ts`, currently `Student_Performance_Quiz.csv`. Students open them by name. To add a dataset, add an entry there and redeploy `compile` and `evaluate`. This works with Piston only; the Judge0 fallback has no pandas and no data files.
