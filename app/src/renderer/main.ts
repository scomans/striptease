import { provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideRouter, withComponentInputBinding, withHashLocation } from '@angular/router';

import { App } from './app/app';
import { routes } from './app/routes';

// Hash URLs: the app scheme serves files, so a path like /mods would not exist on reload.
bootstrapApplication(App, {
  providers: [provideZonelessChangeDetection(), provideRouter(routes, withHashLocation(), withComponentInputBinding())],
}).catch((e: unknown) => console.error(e));
