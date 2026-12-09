-- Reset de senha com código (exige e-mail, 3 tentativas) + link com token longo.
-- Escrita à mão de propósito: o schema do projeto não declara os índices manuais
-- (btree/trgm), então `migrate dev` tentaria DROPAR todos eles. Este arquivo só ADICIONA.

-- AlterTable
ALTER TABLE "tokens_usuario" ADD COLUMN "codigo_hash" VARCHAR(64),
ADD COLUMN "tentativas" INTEGER NOT NULL DEFAULT 0;

-- Os pedidos de recuperação ainda abertos usavam um código de 6 dígitos achado só pelo
-- código (sem e-mail, sem limite de tentativas) e não têm codigo_hash. Invalida todos:
-- o usuário só precisa pedir de novo.
UPDATE "tokens_usuario" SET "usado" = true WHERE "tipo" = 'recuperacao_senha' AND "usado" = false;
