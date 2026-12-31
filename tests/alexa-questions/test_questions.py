"""ASK SDK réel ; configuration factice, jamais lisa_config.py réel."""
import json
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'alexa-terminal'))
from test_skill import envelope, skill
import lisa_questions

QUESTION = {'id': '11111111-1111-4111-8111-111111111111', 'texte': 'Effacer le fichier témoin ?',
    'classe': 'irreversible', 'expiresAt': int(time.time() * 1000) + 60000,
    'choix': [{'id': 'yes', 'texte': 'Confirmer'}, {'id': 'no', 'texte': 'Refuser'}]}


def user_event(action='answer', source=None):
    env = envelope('QuestionsIntent', True)
    env.pop('session')  # UserEvent does not require a live voice session.
    env['request'] = {'type': 'Alexa.Presentation.APL.UserEvent', 'requestId': 'touch-fictif',
        'timestamp': '2026-11-07T10:00:00Z', 'locale': 'fr-FR', 'token': 'lisa-question:' + QUESTION['id'],
        'arguments': ['lisa-question', action, QUESTION['id']] + (['yes'] if action == 'answer' else []),
        'source': source if source is not None else {'type': 'TouchWrapper', 'handler': 'Press', 'id': 'choix-yes'}}
    return env


class QuestionSkillTests(unittest.TestCase):
    def setUp(self):
        self.flag = patch.dict(os.environ, {'CODEBUDDY_ALEXA_QUESTIONS': 'true'})
        self.flag.start()
        self.addCleanup(self.flag.stop)

    def invoke(self, env):
        before = time.perf_counter()
        result = skill.lambda_handler(env, None)['response']
        self.assertLess(time.perf_counter() - before, 1)
        return result

    def test_launch_and_intent_render_buttons_and_expiry_without_listening(self):
        self.assertTrue(hasattr(skill, 'Questions'))
        for intent in [True, False]:
            env = envelope('QuestionsIntent', True)
            if not intent:
                env['request'] = {'type': 'LaunchRequest', 'requestId': 'launch', 'locale': 'fr-FR'}
            with patch('lisa_questions.lire', return_value=QUESTION):
                response = self.invoke(env)
            directive = response['directives'][0]
            self.assertEqual(directive['token'], 'lisa-question:' + QUESTION['id'])
            raw = json.dumps(directive)
            self.assertIn('TouchWrapper', raw)
            self.assertIn('SendEvent', raw)
            self.assertIn('question-expiry', raw)
            self.assertNotIn('shouldEndSession', response)
            self.assertNotIn('IA', raw)

    def test_fallback_no_screen_and_money_have_no_buttons(self):
        for q, screen in [(QUESTION, False), ({**QUESTION, 'classe': 'argent'}, True)]:
            with patch('lisa_questions.lire', return_value=q):
                response = self.invoke(envelope('QuestionsIntent', screen))
            self.assertIn('téléphone', response['outputSpeech']['ssml'])
            self.assertNotIn('TouchWrapper', json.dumps(response))

    def test_touch_sends_only_signed_response_and_displays_status(self):
        with patch('lisa_questions.envoyer', return_value={'ok': True, 'status': 'accepted'}) as send:
            response = self.invoke(user_event())
        self.assertEqual(send.call_args.args[0], {'question': QUESTION['id'], 'choix': 'yes', 'mode': 'toucher'})
        self.assertIn('enregistrée', response['outputSpeech']['ssml'])
        for status, expected in [('already_answered', 'déjà répondue'), ('expired', 'expirée'), ('unknown', 'inconnue')]:
            with patch('lisa_questions.envoyer', return_value={'ok': False, 'status': status}):
                self.assertIn(expected, self.invoke(user_event())['outputSpeech']['ssml'])

    def test_voice_and_forged_event_cannot_approve(self):
        with patch('lisa_questions.envoyer') as send, patch('lisa_questions.lire', return_value=QUESTION):
            for name in ['AMAZON.YesIntent', 'AMAZON.NoIntent', 'ReponseQuestionIntent']:
                env = envelope(name, True, {'choix': {'name': 'choix', 'value': '1'}})
                env['session']['attributes'] = {'lisa_question_id': QUESTION['id']}
                self.assertIn('voix', self.invoke(env)['outputSpeech']['ssml'])
            self.invoke(user_event(source={'type': 'Text', 'handler': 'Mount'}))
            forged = user_event()
            forged['request']['token'] = 'wrong'
            self.invoke(forged)
        send.assert_not_called()

    def test_refresh_removes_answered_question_silently_and_image_template(self):
        with patch('lisa_questions.lire', return_value={}):
            response = self.invoke(user_event('refresh'))
        self.assertNotIn('TouchWrapper', json.dumps(response))
        self.assertIn('déjà répondue', response['directives'][0]['document']['mainTemplate']['items'][0]['text'])
        self.assertNotIn('outputSpeech', response)
        doc = lisa_questions.image_document('https://media.example.invalid/temoin.png', 'Image témoin')
        self.assertIn('best-fit', json.dumps(doc))
        self.assertRaises(ValueError, lisa_questions.image_document, 'http://media.example.invalid/non.png')

    def test_opt_out_launch_is_historical_without_network(self):
        with patch.dict(os.environ, {'CODEBUDDY_ALEXA_QUESTIONS': 'false'}), patch('lisa_questions.envoyer') as send:
            env = envelope('QuestionsIntent')
            env['request'] = {'type': 'LaunchRequest', 'requestId': 'launch'}
            self.assertIn('Quel message', self.invoke(env)['outputSpeech']['ssml'])
        send.assert_not_called()


if __name__ == '__main__':
    unittest.main()
