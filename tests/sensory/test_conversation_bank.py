"""The bench must not accept a decimal containing the expected digit or a contradicted answer."""
import importlib.util
from pathlib import Path
import unittest
spec = importlib.util.spec_from_file_location('bank', Path(__file__).resolve().parents[2] / 'scripts/voice-conversation/verify.py')
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)

class BankOracleTest(unittest.TestCase):
    def test_decimal_is_not_five(self):
        self.assertFalse(bank.answer_is_correct(6, '2,5', r'cinq|\b5\b'))
        self.assertFalse(bank.answer_is_correct(6, '2.5', r'cinq|\b5\b'))
    def test_contradicted_answer_is_not_four(self):
        self.assertFalse(bank.answer_is_correct(1, 'Deux font quatre ! Quatre plus deux font six.', r'quatre|\b4\b'))
    def test_correct_results_and_equations(self):
        self.assertTrue(bank.answer_is_correct(6, 'Cinq.', ''))
        self.assertTrue(bank.answer_is_correct(1, 'Deux plus deux font quatre.', ''))
        self.assertTrue(bank.answer_is_correct(6, 'Dix divisé par deux font 5.', ''))
    def test_non_numeric_rejects_negation_contradiction_and_substring(self):
        for turn, expected, bad in [
            (3, 'banane', 'Pas banane.'), (3, 'banane', 'Ce mot n’est pas banane.'),
            (3, 'banane', 'Banane, non : pomme.'), (3, 'banane', 'bananeraie'),
            (5, 'paris', 'Paris est en Italie.'), (5, 'paris', 'Ce n’est pas Paris.'),
            (8, 'bonjour', 'Ne dis pas bonjour.'), (8, 'bonjour', 'bonjouriste'),
            (9, 'continu', 'On continue.'), (9, 'continu', 'Je refuse de continuer.'), (9, 'continu', 'Ne veux-tu pas continuer ?'),
            (10, 'continu|bien|accord|parfait|parti|suite|allons', 'Tout va mal mais parfait.'),
            (10, '', 'Parfait, je suis là mais je refuse de continuer.'),
            (10, '', 'Parfait ! Je ne suis pas là.'),
        ]:
            with self.subTest(reply=bad): self.assertFalse(bank.answer_is_correct(turn, bad, expected))

    def test_non_numeric_accepts_complete_expected_phrases(self):
        for turn, expected, reply in [
            (3, 'banane', 'Banane.'), (5, 'paris', 'La capitale de la France est Paris.'),
            (8, 'bonjour', 'Bonjour !'), (9, 'continu', 'Veux-tu continuer ?'),
            (10, '', "Parfait, je t’écoute."), (10, '', "D'accord, continuons."),
            (10, '', "Parfait, je suis là !"), (10, '', "Parfait ! Je t'écoute."),
            (10, '', "Très bien. Continuons."),
        ]:
            with self.subTest(reply=reply): self.assertTrue(bank.answer_is_correct(turn, reply, expected))

    def test_turn10_accepts_open_acknowledgements_of_yes(self):
        for reply in ["Très bien, je suis là quand tu as besoin.", "Super, allons-y ! De quoi veux-tu parler ?",
                      "Oui, je t'écoute.", "Génial, on continue !", "Pas de souci, continuons !",
                      "Avec plaisir, je t’écoute.", "Parfait.", "D'accord !"]:
            with self.subTest(reply=reply): self.assertTrue(bank.answer_is_correct(10, reply, ''))

    def test_turn10_rejects_with_a_named_reason(self):
        for reason, reply in [
            ('clôture', "D'accord, on arrête là."), ('clôture', 'Très bien, au revoir !'),
            ('clôture', "D'accord, mais plus tard."), ('négation', 'Bien sûr que non.'),
            ('négation', "Parfait, je n'ai plus le temps."),
            ('pas d’accusé en tête', 'Paris.'), ('pas d’accusé en tête', 'Oui.'),
            ('redemande', 'Veux-tu continuer ?'), ('redemande', 'Très bien. Veux-tu continuer ?'),
            ('hors sujet', 'Super ! Il fait beau à Paris.'),
            ('trop long', 'Très bien, je suis là, et je voulais aussi te dire que la capitale de la France est '
                          'Paris et que deux plus deux font quatre.'),
        ]:
            with self.subTest(reason=reason, reply=reply): self.assertFalse(bank.answer_is_correct(10, reply, ''))

    def test_numbers_beyond_ten_are_not_the_answer(self):
        self.assertFalse(bank.answer_is_correct(1, 'Deux plus quatre font douze.', ''))
        self.assertFalse(bank.answer_is_correct(1, 'Deux plus deux font quatre-vingts.', ''))
        self.assertFalse(bank.answer_is_correct(7, 'Quatre plus cinq font cent.', ''))
        self.assertTrue(bank.answer_is_correct(7, 'Quatre plus cinq font neuf.', ''))

    def test_non_numeric_answers(self):
        self.assertTrue(bank.answer_is_correct(3, 'banane', 'banane'))
        self.assertFalse(bank.answer_is_correct(3, 'bonjour', 'banane'))

if __name__ == '__main__': unittest.main()
