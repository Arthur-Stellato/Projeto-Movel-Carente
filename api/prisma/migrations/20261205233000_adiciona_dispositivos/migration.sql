-- CreateEnum
CREATE TYPE "TipoEventoAcesso" AS ENUM ('login_ok', 'login_falho', 'dispositivo_novo', 'dispositivo_revogado');










-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN     "dispositivo_id" UUID;

-- AlterTable
ALTER TABLE "usuarios" ADD COLUMN     "limite_codigos_zerado_em" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "dispositivos" (
    "id" UUID NOT NULL,
    "usuario_id" UUID NOT NULL,
    "identificador_hash" VARCHAR(64) NOT NULL,
    "nome" VARCHAR(100),
    "confiavel_em" TIMESTAMP(3),
    "revogado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ultimo_acesso_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dispositivos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "codigos_dispositivo" (
    "id" UUID NOT NULL,
    "usuario_id" UUID NOT NULL,
    "dispositivo_id" UUID NOT NULL,
    "codigo_hash" VARCHAR(64) NOT NULL,
    "tentativas" INTEGER NOT NULL DEFAULT 0,
    "expira_em" TIMESTAMP(3) NOT NULL,
    "usado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "codigos_dispositivo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eventos_acesso" (
    "id" UUID NOT NULL,
    "usuario_id" UUID NOT NULL,
    "dispositivo_id" UUID,
    "tipo" "TipoEventoAcesso" NOT NULL,
    "ip_origem" VARCHAR(45),
    "user_agent" VARCHAR(255),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "eventos_acesso_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dispositivos_usuario_id_identificador_hash_key" ON "dispositivos"("usuario_id", "identificador_hash");

-- CreateIndex
CREATE INDEX "codigos_dispositivo_usuario_id_criado_em_idx" ON "codigos_dispositivo"("usuario_id", "criado_em");

-- CreateIndex
CREATE INDEX "eventos_acesso_usuario_id_criado_em_idx" ON "eventos_acesso"("usuario_id", "criado_em");

-- CreateIndex
CREATE INDEX "eventos_acesso_criado_em_idx" ON "eventos_acesso"("criado_em");

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_dispositivo_id_fkey" FOREIGN KEY ("dispositivo_id") REFERENCES "dispositivos"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispositivos" ADD CONSTRAINT "dispositivos_usuario_id_fkey" FOREIGN KEY ("usuario_id") REFERENCES "usuarios"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "codigos_dispositivo" ADD CONSTRAINT "codigos_dispositivo_usuario_id_fkey" FOREIGN KEY ("usuario_id") REFERENCES "usuarios"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "codigos_dispositivo" ADD CONSTRAINT "codigos_dispositivo_dispositivo_id_fkey" FOREIGN KEY ("dispositivo_id") REFERENCES "dispositivos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eventos_acesso" ADD CONSTRAINT "eventos_acesso_usuario_id_fkey" FOREIGN KEY ("usuario_id") REFERENCES "usuarios"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eventos_acesso" ADD CONSTRAINT "eventos_acesso_dispositivo_id_fkey" FOREIGN KEY ("dispositivo_id") REFERENCES "dispositivos"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Revoga sessoes sem dispositivo
UPDATE refresh_tokens SET revogado = true;
