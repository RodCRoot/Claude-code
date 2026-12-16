import { registerRootComponent } from 'expo';

import App from './App';
import { keepBackgroundDeliveryInStep } from './src/native/background';
import { teamworkSync } from './src/native/teamworkSync';

// Before any screen: when the phone wakes the app for a new workout there is no screen at all.
keepBackgroundDeliveryInStep(teamworkSync);

registerRootComponent(App);
