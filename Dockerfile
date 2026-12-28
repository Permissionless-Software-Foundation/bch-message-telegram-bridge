# Dockerfile for bch-message-telegram-bridge (PSF service pattern).
#
# Build:  docker compose build
# Run:    docker compose up -d
#
# No keys, wallets, mnemonics, bot tokens, or state files are baked into the
# image. Wallet material and Telegram credentials are provided at runtime via
# the environment; state is persisted in a mounted ./data volume.

FROM ubuntu:24.04
MAINTAINER Chris Troutner <chris.troutner@gmail.com>

# Update the OS and install any OS packages needed.
RUN apt-get update
RUN apt-get install -y sudo git curl nano gnupg wget

# Install Node 22 and NPM.
RUN apt-get install -y ca-certificates curl gnupg
RUN mkdir -p /etc/apt/keyrings
RUN curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
RUN echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" | tee /etc/apt/sources.list.d/nodesource.list
RUN apt-get update
RUN apt-get install -y nodejs build-essential

# npm registry. Defaults to the canonical npm registry. Override at build time
# with: docker compose build --build-arg NPM_REGISTRY=https://my-mirror.example/
ARG NPM_REGISTRY=https://registry.npmjs.org/
RUN npm set registry ${NPM_REGISTRY}

# Clone the repository and check out the main branch.
WORKDIR /home/safeuser
RUN git clone https://github.com/Permissionless-Software-Foundation/bch-message-telegram-bridge

WORKDIR /home/safeuser/bch-message-telegram-bridge
RUN git checkout main

# Install production dependencies only.
RUN npm install --omit=dev

# State directory (volume-mounted in docker-compose for persistence).
RUN mkdir -p data

# Start script (also volume-mounted in docker-compose for easy tuning).
COPY start-production.sh start-production.sh
RUN chmod +x start-production.sh

# Start the application.
CMD ["./start-production.sh"]
