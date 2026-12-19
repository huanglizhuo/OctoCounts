// Curated framework/tool comparison registry.
//
// Each entry maps one stable /compare/<slug> route to an explicit pair of
// public GitHub repositories. Pairs are hand-picked for high-intent
// "X vs Y lines of code" queries; no arbitrary permutations are generated.
// Both sides of every pair are seeded in data/popular-repos.txt and have
// cached OctoCounts reports, so the SSR pages render from cache.
// An optional `ref` pins a branch/tag/SHA; when omitted the default branch
// report is used.
export const COMPARE_REGISTRY = [
  { slug: "react-vs-vue", name: "React vs Vue", left: { owner: "react", repo: "react" }, right: { owner: "vuejs", repo: "core" } },
  { slug: "angular-vs-react", name: "Angular vs React", left: { owner: "angular", repo: "angular" }, right: { owner: "react", repo: "react" } },
  { slug: "svelte-vs-react", name: "Svelte vs React", left: { owner: "sveltejs", repo: "svelte" }, right: { owner: "react", repo: "react" } },
  { slug: "nextjs-vs-react-router", name: "Next.js vs React Router", left: { owner: "vercel", repo: "next.js" }, right: { owner: "remix-run", repo: "react-router" } },
  { slug: "vite-vs-webpack", name: "Vite vs webpack", left: { owner: "vitejs", repo: "vite" }, right: { owner: "webpack", repo: "webpack" } },
  { slug: "fastify-vs-express", name: "Fastify vs Express", left: { owner: "fastify", repo: "fastify" }, right: { owner: "expressjs", repo: "express" } },
  { slug: "nestjs-vs-express", name: "NestJS vs Express", left: { owner: "nestjs", repo: "nest" }, right: { owner: "expressjs", repo: "express" } },
  { slug: "deno-vs-node", name: "Deno vs Node.js", left: { owner: "denoland", repo: "deno" }, right: { owner: "nodejs", repo: "node" } },
  { slug: "pnpm-vs-yarn", name: "pnpm vs Yarn", left: { owner: "pnpm", repo: "pnpm" }, right: { owner: "yarnpkg", repo: "berry" } },
  { slug: "tensorflow-vs-pytorch", name: "TensorFlow vs PyTorch", left: { owner: "tensorflow", repo: "tensorflow" }, right: { owner: "pytorch", repo: "pytorch" } },
  { slug: "electron-vs-tauri", name: "Electron vs Tauri", left: { owner: "electron", repo: "electron" }, right: { owner: "tauri-apps", repo: "tauri" } },
  { slug: "react-native-vs-flutter", name: "React Native vs Flutter", left: { owner: "react", repo: "react-native" }, right: { owner: "flutter", repo: "flutter" } },
  { slug: "rust-vs-go", name: "Rust vs Go", left: { owner: "rust-lang", repo: "rust" }, right: { owner: "golang", repo: "go" } },
  { slug: "mongodb-vs-postgres", name: "MongoDB vs PostgreSQL", left: { owner: "mongodb", repo: "mongo" }, right: { owner: "postgres", repo: "postgres" } },
  { slug: "grafana-vs-kibana", name: "Grafana vs Kibana", left: { owner: "grafana", repo: "grafana" }, right: { owner: "elastic", repo: "kibana" } },
  { slug: "terraform-vs-ansible", name: "Terraform vs Ansible", left: { owner: "hashicorp", repo: "terraform" }, right: { owner: "ansible", repo: "ansible" } },
  { slug: "nextjs-vs-vite", name: "Next.js vs Vite", left: { owner: "vercel", repo: "next.js" }, right: { owner: "vitejs", repo: "vite" } },
  { slug: "angular-vs-vue", name: "Angular vs Vue", left: { owner: "angular", repo: "angular" }, right: { owner: "vuejs", repo: "core" } },
  { slug: "svelte-vs-vue", name: "Svelte vs Vue", left: { owner: "sveltejs", repo: "svelte" }, right: { owner: "vuejs", repo: "core" } },
  { slug: "neovim-vs-vscode", name: "Neovim vs VS Code", left: { owner: "neovim", repo: "neovim" }, right: { owner: "microsoft", repo: "vscode" } },
  { slug: "kubernetes-vs-docker-compose", name: "Kubernetes vs Docker Compose", left: { owner: "kubernetes", repo: "kubernetes" }, right: { owner: "docker", repo: "compose" } },
  { slug: "kubernetes-vs-terraform", name: "Kubernetes vs Terraform", left: { owner: "kubernetes", repo: "kubernetes" }, right: { owner: "hashicorp", repo: "terraform" } },
  { slug: "prometheus-vs-grafana", name: "Prometheus vs Grafana", left: { owner: "prometheus", repo: "prometheus" }, right: { owner: "grafana", repo: "grafana" } },
  { slug: "nestjs-vs-fastify", name: "NestJS vs Fastify", left: { owner: "nestjs", repo: "nest" }, right: { owner: "fastify", repo: "fastify" } },
  { slug: "prettier-vs-eslint", name: "Prettier vs ESLint", left: { owner: "prettier", repo: "prettier" }, right: { owner: "eslint", repo: "eslint" } },
  { slug: "godot-vs-bevy", name: "Godot vs Bevy", left: { owner: "godotengine", repo: "godot" }, right: { owner: "bevyengine", repo: "bevy" } },
  { slug: "bootstrap-vs-tailwind", name: "Bootstrap vs Tailwind CSS", left: { owner: "twbs", repo: "bootstrap" }, right: { owner: "tailwindlabs", repo: "tailwindcss" } },
  { slug: "django-vs-rails", name: "Django vs Ruby on Rails", left: { owner: "django", repo: "django" }, right: { owner: "rails", repo: "rails" } },
  { slug: "laravel-vs-django", name: "Laravel vs Django", left: { owner: "laravel", repo: "laravel" }, right: { owner: "django", repo: "django" } },
  { slug: "bun-vs-node", name: "Bun vs Node.js", left: { owner: "oven-sh", repo: "bun" }, right: { owner: "nodejs", repo: "node" } },
  { slug: "bun-vs-deno", name: "Bun vs Deno", left: { owner: "oven-sh", repo: "bun" }, right: { owner: "denoland", repo: "deno" } },
  { slug: "esbuild-vs-swc", name: "esbuild vs SWC", left: { owner: "evanw", repo: "esbuild" }, right: { owner: "swc-project", repo: "swc" } },
  { slug: "nuxt-vs-nextjs", name: "Nuxt vs Next.js", left: { owner: "nuxt", repo: "nuxt" }, right: { owner: "vercel", repo: "next.js" } },
  { slug: "astro-vs-nextjs", name: "Astro vs Next.js", left: { owner: "withastro", repo: "astro" }, right: { owner: "vercel", repo: "next.js" } },
  { slug: "solidjs-vs-react", name: "SolidJS vs React", left: { owner: "solidjs", repo: "solid" }, right: { owner: "react", repo: "react" } },
  { slug: "redux-vs-zustand", name: "Redux vs Zustand", left: { owner: "reduxjs", repo: "redux" }, right: { owner: "pmndrs", repo: "zustand" } },
  { slug: "vuex-vs-pinia", name: "Vuex vs Pinia", left: { owner: "vuejs", repo: "vuex" }, right: { owner: "vuejs", repo: "pinia" } },
  { slug: "jest-vs-vitest", name: "Jest vs Vitest", left: { owner: "jestjs", repo: "jest" }, right: { owner: "vitest-dev", repo: "vitest" } },
  { slug: "cypress-vs-playwright", name: "Cypress vs Playwright", left: { owner: "cypress-io", repo: "cypress" }, right: { owner: "microsoft", repo: "playwright" } },
  { slug: "prisma-vs-typeorm", name: "Prisma vs TypeORM", left: { owner: "prisma", repo: "orm" }, right: { owner: "typeorm", repo: "typeorm" } },
  { slug: "prisma-vs-drizzle", name: "Prisma vs Drizzle ORM", left: { owner: "prisma", repo: "orm" }, right: { owner: "drizzle-team", repo: "drizzle-orm" } },
  { slug: "biome-vs-prettier", name: "Biome vs Prettier", left: { owner: "biomejs", repo: "biome" }, right: { owner: "prettier", repo: "prettier" } },
  { slug: "axios-vs-got", name: "Axios vs Got", left: { owner: "axios", repo: "axios" }, right: { owner: "sindresorhus", repo: "got" } },
  { slug: "moment-vs-dayjs", name: "Moment.js vs Day.js", left: { owner: "moment", repo: "moment" }, right: { owner: "iamkun", repo: "dayjs" } },
  { slug: "chartjs-vs-d3", name: "Chart.js vs D3.js", left: { owner: "chartjs", repo: "Chart.js" }, right: { owner: "d3", repo: "d3" } },
  { slug: "threejs-vs-babylonjs", name: "Three.js vs Babylon.js", left: { owner: "mrdoob", repo: "three.js" }, right: { owner: "BabylonJS", repo: "Babylon.js" } },
  { slug: "express-vs-koa", name: "Express vs Koa", left: { owner: "expressjs", repo: "express" }, right: { owner: "koajs", repo: "koa" } },
  { slug: "styled-components-vs-emotion", name: "styled-components vs Emotion", left: { owner: "styled-components", repo: "styled-components" }, right: { owner: "emotion-js", repo: "emotion" } },
  { slug: "flask-vs-django", name: "Flask vs Django", left: { owner: "pallets", repo: "flask" }, right: { owner: "django", repo: "django" } },
  { slug: "fastapi-vs-flask", name: "FastAPI vs Flask", left: { owner: "fastapi", repo: "fastapi" }, right: { owner: "pallets", repo: "flask" } },
  { slug: "pandas-vs-polars", name: "pandas vs Polars", left: { owner: "pandas-dev", repo: "pandas" }, right: { owner: "pola-rs", repo: "polars" } },
  { slug: "numpy-vs-scipy", name: "NumPy vs SciPy", left: { owner: "numpy", repo: "numpy" }, right: { owner: "scipy", repo: "scipy" } },
  { slug: "celery-vs-rq", name: "Celery vs RQ", left: { owner: "celery", repo: "celery" }, right: { owner: "rq", repo: "rq" } },
  { slug: "black-vs-ruff", name: "Black vs Ruff", left: { owner: "psf", repo: "black" }, right: { owner: "astral-sh", repo: "ruff" } },
  { slug: "mypy-vs-pyright", name: "mypy vs Pyright", left: { owner: "python", repo: "mypy" }, right: { owner: "microsoft", repo: "pyright" } },
  { slug: "requests-vs-httpx", name: "Requests vs HTTPX", left: { owner: "psf", repo: "requests" }, right: { owner: "encode", repo: "httpx" } },
  { slug: "uv-vs-poetry", name: "uv vs Poetry", left: { owner: "astral-sh", repo: "uv" }, right: { owner: "python-poetry", repo: "poetry" } },
  { slug: "axum-vs-actix-web", name: "Axum vs Actix Web", left: { owner: "tokio-rs", repo: "axum" }, right: { owner: "actix", repo: "actix-web" } },
  { slug: "rocket-vs-axum", name: "Rocket vs Axum", left: { owner: "rwf2", repo: "Rocket" }, right: { owner: "tokio-rs", repo: "axum" } },
  { slug: "tokio-vs-async-std", name: "Tokio vs async-std", left: { owner: "tokio-rs", repo: "tokio" }, right: { owner: "async-rs", repo: "async-std" } },
  { slug: "yew-vs-leptos", name: "Yew vs Leptos", left: { owner: "yewstack", repo: "yew" }, right: { owner: "leptos-rs", repo: "leptos" } },
  { slug: "ripgrep-vs-fd", name: "ripgrep vs fd", left: { owner: "BurntSushi", repo: "ripgrep" }, right: { owner: "sharkdp", repo: "fd" } },
  { slug: "gin-vs-echo", name: "Gin vs Echo", left: { owner: "gin-gonic", repo: "gin" }, right: { owner: "labstack", repo: "echo" } },
  { slug: "zap-vs-logrus", name: "Zap vs Logrus", left: { owner: "uber-go", repo: "zap" }, right: { owner: "sirupsen", repo: "logrus" } },
  { slug: "cobra-vs-urfave-cli", name: "Cobra vs urfave/cli", left: { owner: "spf13", repo: "cobra" }, right: { owner: "urfave", repo: "cli" } },
  { slug: "hugo-vs-jekyll", name: "Hugo vs Jekyll", left: { owner: "gohugoio", repo: "hugo" }, right: { owner: "jekyll", repo: "jekyll" } },
  { slug: "spring-boot-vs-quarkus", name: "Spring Boot vs Quarkus", left: { owner: "spring-projects", repo: "spring-boot" }, right: { owner: "quarkusio", repo: "quarkus" } },
  { slug: "spring-boot-vs-micronaut", name: "Spring Boot vs Micronaut", left: { owner: "spring-projects", repo: "spring-boot" }, right: { owner: "micronaut-projects", repo: "micronaut-core" } },
  { slug: "ktor-vs-spring-boot", name: "Ktor vs Spring Boot", left: { owner: "ktorio", repo: "ktor" }, right: { owner: "spring-projects", repo: "spring-boot" } },
  { slug: "maven-vs-gradle", name: "Maven vs Gradle", left: { owner: "apache", repo: "maven" }, right: { owner: "gradle", repo: "gradle" } },
  { slug: "elasticsearch-vs-opensearch", name: "Elasticsearch vs OpenSearch", left: { owner: "elastic", repo: "elasticsearch" }, right: { owner: "opensearch-project", repo: "OpenSearch" } },
  { slug: "rails-vs-sinatra", name: "Ruby on Rails vs Sinatra", left: { owner: "rails", repo: "rails" }, right: { owner: "sinatra", repo: "sinatra" } },
  { slug: "sidekiq-vs-resque", name: "Sidekiq vs Resque", left: { owner: "sidekiq", repo: "sidekiq" }, right: { owner: "resque", repo: "resque" } },
  { slug: "laravel-vs-symfony", name: "Laravel vs Symfony", left: { owner: "laravel", repo: "laravel" }, right: { owner: "symfony", repo: "symfony" } },
  { slug: "wordpress-vs-drupal", name: "WordPress vs Drupal", left: { owner: "WordPress", repo: "WordPress" }, right: { owner: "drupal", repo: "drupal" } },
  { slug: "cmake-vs-meson", name: "CMake vs Meson", left: { owner: "Kitware", repo: "CMake" }, right: { owner: "mesonbuild", repo: "meson" } },
  { slug: "gcc-vs-llvm", name: "GCC vs LLVM", left: { owner: "gcc-mirror", repo: "gcc" }, right: { owner: "llvm", repo: "llvm-project" } },
  { slug: "nlohmann-json-vs-rapidjson", name: "nlohmann/json vs RapidJSON", left: { owner: "nlohmann", repo: "json" }, right: { owner: "Tencent", repo: "rapidjson" } },
  { slug: "protobuf-vs-flatbuffers", name: "Protocol Buffers vs FlatBuffers", left: { owner: "protocolbuffers", repo: "protobuf" }, right: { owner: "google", repo: "flatbuffers" } },
  { slug: "swift-vs-kotlin", name: "Swift vs Kotlin", left: { owner: "swiftlang", repo: "swift" }, right: { owner: "JetBrains", repo: "kotlin" } },
  { slug: "alamofire-vs-moya", name: "Alamofire vs Moya", left: { owner: "Alamofire", repo: "Alamofire" }, right: { owner: "Moya", repo: "Moya" } },
  { slug: "vim-vs-neovim", name: "Vim vs Neovim", left: { owner: "vim", repo: "vim" }, right: { owner: "neovim", repo: "neovim" } },
  { slug: "emacs-vs-vim", name: "Emacs vs Vim", left: { owner: "emacs-mirror", repo: "emacs" }, right: { owner: "vim", repo: "vim" } },
  { slug: "alacritty-vs-kitty", name: "Alacritty vs Kitty", left: { owner: "alacritty", repo: "alacritty" }, right: { owner: "kovidgoyal", repo: "kitty" } },
  { slug: "nushell-vs-fish", name: "Nushell vs Fish", left: { owner: "nushell", repo: "nushell" }, right: { owner: "fish-shell", repo: "fish-shell" } },
  { slug: "langchain-vs-llamaindex", name: "LangChain vs LlamaIndex", left: { owner: "langchain-ai", repo: "langchain" }, right: { owner: "run-llama", repo: "llama_index" } },
  { slug: "ollama-vs-llama-cpp", name: "Ollama vs llama.cpp", left: { owner: "ollama", repo: "ollama" }, right: { owner: "ggml-org", repo: "llama.cpp" } },
  { slug: "vllm-vs-tgi", name: "vLLM vs Text Generation Inference", left: { owner: "vllm-project", repo: "vllm" }, right: { owner: "huggingface", repo: "text-generation-inference" } },
  { slug: "transformers-vs-diffusers", name: "Transformers vs Diffusers", left: { owner: "huggingface", repo: "transformers" }, right: { owner: "huggingface", repo: "diffusers" } },
  { slug: "milvus-vs-qdrant", name: "Milvus vs Qdrant", left: { owner: "milvus-io", repo: "milvus" }, right: { owner: "qdrant", repo: "qdrant" } },
  { slug: "redis-vs-memcached", name: "Redis vs Memcached", left: { owner: "redis", repo: "redis" }, right: { owner: "memcached", repo: "memcached" } },
  { slug: "mysql-vs-postgres", name: "MySQL vs PostgreSQL", left: { owner: "mysql", repo: "mysql-server" }, right: { owner: "postgres", repo: "postgres" } },
  { slug: "kafka-vs-rabbitmq", name: "Kafka vs RabbitMQ", left: { owner: "apache", repo: "kafka" }, right: { owner: "rabbitmq", repo: "rabbitmq-server" } },
  { slug: "clickhouse-vs-druid", name: "ClickHouse vs Druid", left: { owner: "ClickHouse", repo: "ClickHouse" }, right: { owner: "apache", repo: "druid" } },
  { slug: "cassandra-vs-scylla", name: "Cassandra vs ScyllaDB", left: { owner: "apache", repo: "cassandra" }, right: { owner: "scylladb", repo: "scylladb" } },
  { slug: "cockroachdb-vs-yugabyte", name: "CockroachDB vs YugabyteDB", left: { owner: "cockroachdb", repo: "cockroach" }, right: { owner: "yugabyte", repo: "yugabyte-db" } },
  { slug: "docker-vs-podman", name: "Docker vs Podman", left: { owner: "moby", repo: "moby" }, right: { owner: "podman-container-tools", repo: "podman" } },
  { slug: "helm-vs-kustomize", name: "Helm vs Kustomize", left: { owner: "helm", repo: "helm" }, right: { owner: "kubernetes-sigs", repo: "kustomize" } },
  { slug: "argo-cd-vs-flux", name: "Argo CD vs Flux", left: { owner: "argoproj", repo: "argo-cd" }, right: { owner: "fluxcd", repo: "flux2" } },
  { slug: "nomad-vs-kubernetes", name: "Nomad vs Kubernetes", left: { owner: "hashicorp", repo: "nomad" }, right: { owner: "kubernetes", repo: "kubernetes" } },
  { slug: "vllm-vs-ollama", name: "vLLM vs Ollama", left: { owner: "vllm-project", repo: "vllm" }, right: { owner: "ollama", repo: "ollama" } },
  { slug: "dify-vs-n8n", name: "Dify vs n8n", left: { owner: "langgenius", repo: "dify" }, right: { owner: "n8n-io", repo: "n8n" } },
  { slug: "open-webui-vs-librechat", name: "Open WebUI vs LibreChat", left: { owner: "open-webui", repo: "open-webui" }, right: { owner: "danny-avila", repo: "LibreChat" } },
  { slug: "crewai-vs-autogen", name: "CrewAI vs AutoGen", left: { owner: "crewAIInc", repo: "crewAI" }, right: { owner: "microsoft", repo: "autogen" } },
  { slug: "aider-vs-cline", name: "Aider vs Cline", left: { owner: "Aider-AI", repo: "aider" }, right: { owner: "cline", repo: "cline" } },
  { slug: "ruff-vs-pylint", name: "Ruff vs Pylint", left: { owner: "astral-sh", repo: "ruff" }, right: { owner: "pylint-dev", repo: "pylint" } },
  { slug: "biome-vs-eslint", name: "Biome vs ESLint", left: { owner: "biomejs", repo: "biome" }, right: { owner: "eslint", repo: "eslint" } },
  { slug: "hono-vs-express", name: "Hono vs Express", left: { owner: "honojs", repo: "hono" }, right: { owner: "expressjs", repo: "express" } },
  { slug: "shadcn-ui-vs-mui", name: "shadcn/ui vs MUI", left: { owner: "shadcn-ui", repo: "ui" }, right: { owner: "mui", repo: "material-ui" } },
  { slug: "clickhouse-vs-duckdb", name: "ClickHouse vs DuckDB", left: { owner: "ClickHouse", repo: "ClickHouse" }, right: { owner: "duckdb", repo: "duckdb" } },
  { slug: "redis-vs-valkey", name: "Redis vs Valkey", left: { owner: "redis", repo: "redis" }, right: { owner: "valkey-io", repo: "valkey" } },
  { slug: "supabase-vs-appwrite", name: "Supabase vs Appwrite", left: { owner: "supabase", repo: "supabase" }, right: { owner: "appwrite", repo: "appwrite" } },
  { slug: "gin-vs-fiber", name: "Gin vs Fiber", left: { owner: "gin-gonic", repo: "gin" }, right: { owner: "gofiber", repo: "fiber" } },
  { slug: "pytorch-vs-jax", name: "PyTorch vs JAX", left: { owner: "pytorch", repo: "pytorch" }, right: { owner: "jax-ml", repo: "jax" } },
  { slug: "sqlite-vs-duckdb", name: "SQLite vs DuckDB", left: { owner: "sqlite", repo: "sqlite" }, right: { owner: "duckdb", repo: "duckdb" } },
  { slug: "zig-vs-rust", name: "Zig vs Rust", left: { owner: "ziglang", repo: "zig" }, right: { owner: "rust-lang", repo: "rust" } },
  { slug: "pnpm-vs-bun", name: "pnpm vs Bun", left: { owner: "pnpm", repo: "pnpm" }, right: { owner: "oven-sh", repo: "bun" } },
  { slug: "biome-vs-oxc", name: "Biome vs Oxc", left: { owner: "biomejs", repo: "biome" }, right: { owner: "oxc-project", repo: "oxc" } },
  { slug: "tauri-vs-wails", name: "Tauri vs Wails", left: { owner: "tauri-apps", repo: "tauri" }, right: { owner: "wailsapp", repo: "wails" } },
];

const COMPARISON_BY_SLUG = new Map(COMPARE_REGISTRY.map((entry) => [entry.slug, entry]));
const COMPARISON_INDEX = new Map(COMPARE_REGISTRY.map((entry, index) => [entry, index]));
const COMPARISONS_BY_REPO = new Map();
for (const entry of COMPARE_REGISTRY) {
  for (const side of [entry.left, entry.right]) {
    const key = `${side.owner}/${side.repo}`.toLowerCase();
    let list = COMPARISONS_BY_REPO.get(key);
    if (!list) {
      list = [];
      COMPARISONS_BY_REPO.set(key, list);
    }
    if (!list.includes(entry)) list.push(entry);
  }
}

export function findCuratedComparison(slug) {
  return COMPARISON_BY_SLUG.get(slug) || null;
}

const COMPARISONS_BY_LANGUAGE = {
  JavaScript: ["react-vs-vue", "nextjs-vs-vite", "vite-vs-webpack", "angular-vs-vue", "svelte-vs-vue", "jest-vs-vitest", "cypress-vs-playwright", "axios-vs-got", "moment-vs-dayjs", "chartjs-vs-d3", "threejs-vs-babylonjs", "express-vs-koa", "prettier-vs-eslint", "open-webui-vs-librechat", "biome-vs-eslint", "hono-vs-express", "shadcn-ui-vs-mui"],
  TypeScript: ["nextjs-vs-vite", "angular-vs-vue", "svelte-vs-vue", "react-vs-vue", "pnpm-vs-yarn", "pnpm-vs-bun", "prisma-vs-typeorm", "prisma-vs-drizzle", "styled-components-vs-emotion", "grafana-vs-kibana", "dify-vs-n8n", "open-webui-vs-librechat", "aider-vs-cline", "hono-vs-express", "shadcn-ui-vs-mui", "supabase-vs-appwrite"],
  Rust: ["rust-vs-go", "zig-vs-rust", "deno-vs-node", "electron-vs-tauri", "tauri-vs-wails", "axum-vs-actix-web", "rocket-vs-axum", "tokio-vs-async-std", "yew-vs-leptos", "ripgrep-vs-fd", "alacritty-vs-kitty", "nushell-vs-fish", "uv-vs-poetry", "ruff-vs-pylint", "biome-vs-eslint", "biome-vs-oxc", "biome-vs-prettier"],
  Go: ["rust-vs-go", "kubernetes-vs-terraform", "kubernetes-vs-docker-compose", "prometheus-vs-grafana", "terraform-vs-ansible", "gin-vs-echo", "gin-vs-fiber", "zap-vs-logrus", "cobra-vs-urfave-cli", "hugo-vs-jekyll", "cockroachdb-vs-yugabyte", "docker-vs-podman", "helm-vs-kustomize", "argo-cd-vs-flux", "nomad-vs-kubernetes", "milvus-vs-qdrant", "vllm-vs-ollama", "tauri-vs-wails"],
  Python: ["tensorflow-vs-pytorch", "pytorch-vs-jax", "django-vs-rails", "laravel-vs-django", "flask-vs-django", "fastapi-vs-flask", "pandas-vs-polars", "numpy-vs-scipy", "celery-vs-rq", "black-vs-ruff", "mypy-vs-pyright", "requests-vs-httpx", "uv-vs-poetry", "langchain-vs-llamaindex", "vllm-vs-tgi", "transformers-vs-diffusers", "vllm-vs-ollama", "dify-vs-n8n", "crewai-vs-autogen", "aider-vs-cline", "ruff-vs-pylint"],
  "C++": ["tensorflow-vs-pytorch", "pytorch-vs-jax", "electron-vs-tauri", "godot-vs-bevy", "cmake-vs-meson", "gcc-vs-llvm", "nlohmann-json-vs-rapidjson", "protobuf-vs-flatbuffers", "ollama-vs-llama-cpp", "clickhouse-vs-druid", "cassandra-vs-scylla", "mysql-vs-postgres", "clickhouse-vs-duckdb", "sqlite-vs-duckdb"],
  "C": ["neovim-vs-vscode", "mongodb-vs-postgres", "vim-vs-neovim", "emacs-vs-vim", "gcc-vs-llvm", "redis-vs-memcached", "mysql-vs-postgres", "redis-vs-valkey", "sqlite-vs-duckdb"],
  Java: ["spring-boot-vs-quarkus", "spring-boot-vs-micronaut", "maven-vs-gradle", "elasticsearch-vs-opensearch", "kafka-vs-rabbitmq", "clickhouse-vs-druid", "cassandra-vs-scylla"],
  Kotlin: ["ktor-vs-spring-boot", "swift-vs-kotlin"],
  Swift: ["swift-vs-kotlin", "alamofire-vs-moya"],
  Dart: ["react-native-vs-flutter"],
  Ruby: ["django-vs-rails", "rails-vs-sinatra", "sidekiq-vs-resque", "hugo-vs-jekyll"],
  PHP: ["laravel-vs-django", "laravel-vs-symfony", "wordpress-vs-drupal", "supabase-vs-appwrite"],
  Shell: ["nushell-vs-fish"],
  Zig: ["zig-vs-rust", "bun-vs-deno", "bun-vs-node", "pnpm-vs-bun"],
  Lua: ["neovim-vs-vscode", "vim-vs-neovim"],
  HTML: ["bootstrap-vs-tailwind", "astro-vs-nextjs"],
  CSS: ["bootstrap-vs-tailwind", "styled-components-vs-emotion"],
};

const LANGUAGE_COMPARISON_ENTRIES = new Map(
  Object.entries(COMPARISONS_BY_LANGUAGE).map(([language, slugs]) => [
    language,
    slugs.map((slug) => COMPARISON_BY_SLUG.get(slug)).filter(Boolean),
  ])
);

/// Curated comparisons for a report page: first every comparison this
/// repository is part of (react/react -> React vs Vue, ...), then up to three
/// matching its top programming language, so every long-tail /github/* page
/// links into the compare corpus with topical anchors. Shared by the edge
/// report page and the client report page.
export function relatedComparisons(repoFullName, topLanguageName) {
  const fullName = String(repoFullName ?? "").toLowerCase();
  const own = COMPARISONS_BY_REPO.get(fullName) || [];
  const byLanguage = (LANGUAGE_COMPARISON_ENTRIES.get(topLanguageName) || []).slice(0, 3);
  return [...new Set([...own, ...byLanguage])].slice(0, 4);
}

/// Comparisons that share a repository with `slug`, then comparisons in the
/// same implementation-language ecosystems when the pair has fewer than four
/// direct neighbors. Registry order keeps every page deterministic.
export function adjacentComparisons(slug) {
  const entry = COMPARISON_BY_SLUG.get(slug);
  if (!entry) return [];
  const leftKey = `${entry.left.owner}/${entry.left.repo}`.toLowerCase();
  const rightKey = `${entry.right.owner}/${entry.right.repo}`.toLowerCase();
  const candidates = new Set([
    ...(COMPARISONS_BY_REPO.get(leftKey) || []),
    ...(COMPARISONS_BY_REPO.get(rightKey) || []),
  ]);
  candidates.delete(entry);
  if (candidates.size < 4) {
    const languages = Object.entries(COMPARISONS_BY_LANGUAGE)
      .filter(([, slugs]) => slugs.includes(slug))
      .map(([language]) => language);
    for (const language of languages) {
      for (const candidate of LANGUAGE_COMPARISON_ENTRIES.get(language) || []) {
        if (candidate !== entry) candidates.add(candidate);
      }
    }
  }
  // Every curated pair should have a language neighborhood. Retain a safe
  // registry fallback for a future entry whose language metadata is omitted.
  if (candidates.size < 4) {
    for (const candidate of COMPARE_REGISTRY) {
      if (candidate !== entry) candidates.add(candidate);
    }
  }
  return [...candidates]
    .sort((a, b) => COMPARISON_INDEX.get(a) - COMPARISON_INDEX.get(b))
    .slice(0, 6);
}

/// The curated comparisons of one programming language, for the language
/// leaderboards: what readers of the Rust leaderboard can compare next.
export function comparisonsForLanguage(languageName) {
  return [...(LANGUAGE_COMPARISON_ENTRIES.get(languageName) || [])];
}
