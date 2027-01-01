# Budget des appels entre pairs

Les appels entrants doivent respecter à la fois un plafond de jetons par appel et le budget du pair. Un dépassement de budget doit être signalé avant de solliciter le fournisseur. Les conversations persistantes suivent les mêmes règles que les appels ponctuels.

[Tests du budget](../../../tests/fleet/peer-cost-cap.test.ts)
